#!/usr/bin/env node

/**
 * Import REAL per-video coordinates produced by PedX-Insight's localization pipeline
 * (Monocular-OSM-Localization) into the videos table — replacing the mock coordinates
 * from add-mock-video-coordinates.js.
 *
 * Input CSV: summary_data/all_video_locations.csv, produced in PedX-Insight by
 *   python main.py --mode localize --source_video_path VIDEO [--city "City, Country"]
 *   python get_all_video_locations.py
 * Columns: city, link, video_name, lat, lon, confidence_level, confidence_spread_m,
 *          street_names, status, source, city_lat, city_lon, result_json, candidates
 * (link = bare YouTube id = videos.link; status 'ok' means lat/lon are real estimates)
 *
 * Usage:
 *   node scripts/import-video-coordinates.js [--csv <path>] [--dry-run]
 *   env VIDEO_LOCATIONS_CSV overrides the default path; --csv beats both.
 *
 * Rows with status='ok': UPDATE latitude, longitude, localization_confidence,
 * street_name, localization_status (deliberately OVERWRITES mock coords).
 * Other rows clear coordinates and their source binding; raw attempts stay in Insight.
 * Run scripts/migrate-add-localization-fields.sql once beforehand.
 */

// Try .env.local first, then fall back to .env
require('dotenv').config({ path: '.env.local' });
if (!process.env.DATABASE_URL) {
  require('dotenv').config({ path: '.env' });
}
const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const { Pool } = require('pg');
const { databaseConfig } = require('./lib/db-config');
const { assertStandaloneImportAllowed } = require('./lib/release-guard');

// --- CLI args ---
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const csvFlagIndex = args.indexOf('--csv');
const defaultCsvPath =
  (csvFlagIndex !== -1 && args[csvFlagIndex + 1]) ||
  process.env.VIDEO_LOCATIONS_CSV ||
  path.join('summary_data', 'all_video_locations.csv');

// Every stored location field with the type its JSON value is read as.
const LOCATION_TYPES = {
  latitude: 'numeric', longitude: 'numeric', localization_confidence: 'text', street_name: 'text',
  localization_status: 'text', localization_spread_m: 'numeric', localization_candidates: 'jsonb',
  localization_route: 'jsonb', localization_route_length_m: 'numeric', localization_trajectory_source: 'text',
  localization_source_video_sha256: 'text', localization_analysis_run_id: 'text',
  localization_origin_run_id: 'text', localized_at: 'timestamptz',
};
// A row without a position clears the old geographic evidence as one unit: its fields are
// NULL. A row that names its source clip or run updates only the video that still has them.
const UPDATE_LOCATIONS = `UPDATE videos
  SET ${Object.keys(LOCATION_TYPES).map(column => `${column} = located.${column}`).join(', ')},
    last_updated_at = CASE WHEN located.localization_status = 'ok' THEN CURRENT_TIMESTAMP ELSE videos.last_updated_at END
  FROM jsonb_to_recordset($1::jsonb) AS located(link text, ${Object.entries(LOCATION_TYPES).map(([column, type]) => `${column} ${type}`).join(', ')})
  WHERE videos.link = located.link
    AND (located.localization_source_video_sha256 IS NULL OR videos.source_video_sha256 = located.localization_source_video_sha256)
    AND (located.localization_analysis_run_id IS NULL OR videos.analysis_run_id = located.localization_analysis_run_id)
  RETURNING videos.link, videos.video_name`;
const BATCH_SIZE = 500;

function readCSV(filePath) {
  return new Promise((resolve, reject) => {
    const results = [];
    fs.createReadStream(filePath, { encoding: 'utf8' })
      .pipe(csv({ skipEmptyLines: true }))
      .on('data', (data) => results.push(data))
      .on('end', () => resolve(results))
      .on('error', reject);
  });
}

function parseCoord(value, min, max) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

async function importVideoCoordinates({ db = null, csvPath = defaultCsvPath, dryRun: preview = dryRun } = {}) {
  const ownsClient = !db;
  let ownedPool = null;
  let transactionStarted = false;
  if (!db && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  if (!fs.existsSync(csvPath)) {
    throw new Error(`Localization CSV not found: ${csvPath}`);
  }

  if (ownsClient) ownedPool = new Pool(databaseConfig());

  const pool = db || await ownedPool.connect();
  try {
    if (ownsClient && !preview) {
      await pool.query('BEGIN'); transactionStarted = true;
      await assertStandaloneImportAllowed(pool);
    }
    console.log(`🔄 Importing real video coordinates from ${csvPath}${preview ? ' (DRY RUN)' : ''}\n`);

    const rows = await readCSV(csvPath);
    console.log(`1. Read ${rows.length} localization rows\n`);

    let skippedBadRows = 0;
    const locations = [];

    console.log('2. Applying updates...');
    const seenLinks = new Set();
    for (const row of rows) {
      const link = (row.link || '').trim();
      const status = (row.status || '').trim();
      if (!link) {
        skippedBadRows++;
        continue;
      }
      if (seenLinks.has(link)) throw new Error(`Duplicate localization row: ${link}`);
      seenLinks.add(link);

      if (status === 'ok') {
        const lat = parseCoord(row.lat, -90, 90);
        const lon = parseCoord(row.lon, -180, 180);
        if (lat === null || lon === null) {
          skippedBadRows++;
          console.log(`   ⚠️  ${link}: status=ok but unusable lat/lon ('${row.lat}', '${row.lon}') — skipped`);
          continue;
        }
        const confidence = (row.confidence_level || '').trim() || null;
        const street = (row.street_names || '').trim() || null;
        const spread = parseFloat(row.confidence_spread_m);
        const spreadM = Number.isFinite(spread) && spread >= 0 ? spread : null;
        // candidates is a JSON array string (null if absent or empty).
        let candidates = null;
        const rawCandidates = (row.candidates || '').trim();
        if (rawCandidates) {
          try {
            const parsed = JSON.parse(rawCandidates);
            if (!Array.isArray(parsed)) throw new Error('Candidates must be an array');
            if (parsed.length) candidates = parsed;
          } catch (cause) { throw new Error(`Invalid candidates JSON for ${link}`, { cause }); }
        }

        // route_latlon is a JSON array of [lat, lon] pairs — the camera's estimated path
        // through the city. Absent for rows written before localize.py carried it, and for
        // videos where no route was recovered; both stay NULL rather than becoming '[]',
        // so "no route estimated" is distinguishable from "route estimated as empty".
        let route = null;
        const rawRoute = (row.route_latlon || '').trim();
        if (rawRoute) {
          try {
            const parsed = JSON.parse(rawRoute);
            const points = Array.isArray(parsed)
              ? parsed.filter(p => Array.isArray(p) && p.length >= 2 &&
                  Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])) &&
                  Math.abs(Number(p[0])) <= 90 && Math.abs(Number(p[1])) <= 180)
                .map(p => [Number(p[0]), Number(p[1])])
              : [];
            if (!Array.isArray(parsed) || points.length !== parsed.length) throw new Error('Invalid route coordinates');
            // A polyline needs two points; a single point is already the chosen position.
            if (points.length >= 2) route = points;
          } catch (cause) { throw new Error(`Invalid route JSON for ${link}`, { cause }); }
        }
        const routeLenRaw = parseFloat(row.route_length_m);
        const routeLen = Number.isFinite(routeLenRaw) && routeLenRaw >= 0 ? routeLenRaw : null;
        const trajSource = (row.trajectory_source || '').trim() || null;
        const sourceHash = (row.source_video_sha256 || '').trim().toLowerCase() || null;
        const analysisRunId = (row.analysis_run_id || '').trim() || null;
        const originRunId = (row.localization_origin_run_id || '').trim() || null;
        const localizedAt = (row.localized_at || '').trim() || null;
        if (sourceHash && !/^[a-f0-9]{64}$/.test(sourceHash)) throw new Error(`Invalid localization source hash for ${link}`);
        if (localizedAt && !Number.isFinite(Date.parse(localizedAt))) throw new Error(`Invalid localized_at for ${link}`);

        if (preview) {
          console.log(`   [dry-run] ${link}: latitude=${lat}, longitude=${lon}, confidence=${confidence}, spread_m=${spreadM}, candidates=${candidates?.length ?? 0}, route=${route?.length ?? 0} pts, street=${street}`);
        }
        locations.push({
          link, latitude: lat, longitude: lon, localization_confidence: confidence,
          street_name: street ? street.slice(0, 255) : null, localization_status: status,
          localization_spread_m: spreadM, localization_candidates: candidates, localization_route: route,
          localization_route_length_m: routeLen, localization_trajectory_source: trajSource,
          localization_source_video_sha256: sourceHash, localization_analysis_run_id: analysisRunId,
          localization_origin_run_id: originRunId, localized_at: localizedAt,
        });
      } else {
        if (preview) console.log(`   [dry-run] ${link}: localization_status=${status || 'unknown'} (status only)`);
        locations.push({ link, localization_status: status || 'unknown' });
      }
    }

    const names = new Map();
    if (preview) {
      for (const { link } of locations) names.set(link, link);
    } else {
      for (let start = 0; start < locations.length; start += BATCH_SIZE) {
        const result = await pool.query(UPDATE_LOCATIONS, [JSON.stringify(locations.slice(start, start + BATCH_SIZE))]);
        for (const row of result.rows) names.set(row.link, row.video_name);
      }
    }
    const stored = locations.filter(({ link }) => names.has(link));
    for (const { link } of locations) {
      if (!names.has(link)) console.log(`   ⚠️  ${link}: no videos row with this link and source — run the aggregator first`);
    }
    const linkNotFound = locations.length - stored.length;
    const located = stored.filter(row => row.localization_status === 'ok');
    const updatedOk = located.length;
    const statusOnly = stored.length - updatedOk;
    console.log('');

    console.log('3. Summary:');
    console.log(`   ✅ Real coordinates written: ${updatedOk}`);
    console.log(`   ℹ️  Status-only updates:     ${statusOnly}`);
    console.log(`   ⚠️  Links not in DB:         ${linkNotFound}`);
    console.log(`   ⚠️  Skipped bad rows:        ${skippedBadRows}\n`);

    if (located.length && !preview) {
      console.log('   📍 Sample updates:');
      for (const row of located.slice(0, 5)) {
        console.log(`      - ${names.get(row.link)} → ${row.latitude}, ${row.longitude} (${row.localization_confidence || 'n/a'})`);
      }
      console.log('');
    }

    if (linkNotFound || skippedBadRows) throw new Error(`Localization rejected ${linkNotFound + skippedBadRows} rows`);
    if (!preview) {
      const verify = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE localization_status = 'ok') as localized_ok,
          COUNT(*) FILTER (WHERE latitude IS NOT NULL) as with_coords,
          COUNT(*) as total
        FROM videos
      `);
      const stats = verify.rows[0];
      console.log(`4. DB state: ${stats.localized_ok} videos localized (status=ok), ` +
                  `${stats.with_coords}/${stats.total} with coordinates\n`);
    }

    if (transactionStarted) await pool.query('COMMIT');
    return { updatedOk, statusOnly };

  } catch (error) {
    if (transactionStarted) await pool.query('ROLLBACK');
    throw error;
  } finally {
    if (ownsClient) { pool.release(); await ownedPool.end(); }
  }
}

if (require.main === module) {
  importVideoCoordinates().catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { importVideoCoordinates, parseCoord };

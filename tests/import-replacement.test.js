const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Aggregator = require('../scripts/aggregate-csv-data');
const { importVideoCoordinates, parseCoord } = require('../scripts/import-video-coordinates');
const { assertStandaloneImportAllowed } = require('../scripts/lib/release-guard');

function temporary(t, csv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pedx-import-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'locations.csv');
  if (csv != null) fs.writeFileSync(file, csv);
  return { dir, file };
}
test('reanalyzed video replaces disappeared tracks and every pedestrian attribute', async () => {
  const stored = new Map();
  const queries = [];
  const db = { query: async (sql, values) => {
    queries.push(sql);
    if (sql.startsWith('DELETE FROM pedestrians')) stored.clear();
    if (sql.startsWith('INSERT INTO pedestrians')) {
      const columns = sql.match(/\((.*?)\)/)[1].split(',').map(value => value.trim());
      const row = Object.fromEntries(columns.map((column, index) => [column, values[index]]));
      stored.set(row.track_id, row);
    }
    return { rows: [] };
  } };
  const importer = new Aggregator({ db });
  importer.videoCache.set('abcdefghijk', 7);
  await importer.aggregatePedestrians([{ link: 'abcdefghijk', track_id: 1, weather: 'rain', backpack: '1', car: '1' }]);
  assert.equal(stored.get(1).backpack, true);
  await importer.aggregatePedestrians([{ link: 'abcdefghijk', track_id: 2, weather: 'cloudy', backpack: '0', car: '0', avg_road_width: '8.5' }]);
  assert.equal(stored.size, 1);
  assert.equal(stored.has(1), false);
  assert.equal(stored.get(2).weather, 'cloudy');
  assert.equal(stored.get(2).car, false);
  assert.equal(stored.get(2).avg_road_width, 8.5);
  await importer.aggregatePedestrians([]);
  assert.equal(stored.size, 0);
  assert.equal(queries.filter(sql => sql.startsWith('DELETE')).length, 3);
});
test('pedestrian SQL errors propagate to the transaction owner', async () => {
  const importer = new Aggregator({ db: { query: async sql => { if (sql.startsWith('INSERT')) throw new Error('insert rejected'); return { rows: [] }; } } });
  importer.videoCache.set('abcdefghijk', 7);
  await assert.rejects(() => importer.aggregatePedestrians([{ link: 'abcdefghijk', track_id: 1 }]), /Pedestrian import failed/);
});
test('ambiguous legacy cities are refused instead of assigning an arbitrary country/admin row', async () => {
  const importer = new Aggregator({ db: { query: async () => ({ rows: [1, 2].map(id => ({ id, city: 'Springfield', country: 'United States', state: 'IL' })) }) } });
  await assert.rejects(() => importer.aggregateCities([{ city_id: 'place:us:il:springfield', city: 'Springfield', country: 'United States', state: 'IL' }]), /Ambiguous legacy city/);
});
test('failed localization clears an old location, uncertainty and route together', async t => {
  const { file } = temporary(t, 'link,status\nabcdefghijk,network_error\n');
  const queries = [];
  const db = { query: async (sql, values) => {
    queries.push(sql);
    if (!sql.startsWith('UPDATE')) return { rows: [{ localized_ok: 0, with_coords: 0, total: 1 }] };
    assert.deepEqual(JSON.parse(values[0]), [{ link: 'abcdefghijk', localization_status: 'network_error' }]);
    return { rows: [{ link: 'abcdefghijk', video_name: 'fixture' }] };
  } };
  await importVideoCoordinates({ db, csvPath: file });
  for (const column of ['latitude', 'localization_confidence', 'localization_route']) {
    assert.match(queries[0], new RegExp(`${column} = located\\.${column}`));
  }
  assert.ok(!queries.some(sql => /^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)));
});
test('malformed localization and unknown video rows reject the whole import', async t => {
  const { file } = temporary(t, 'link,status,lat,lon\nabcdefghijk,ok,50garbage,3\n');
  const db = { query: async () => ({ rows: [] }) };
  await assert.rejects(() => importVideoCoordinates({ db, csvPath: file }), /rejected/);
  fs.writeFileSync(file, 'link,status\nabcdefghijk,network_error\n');
  await assert.rejects(() => importVideoCoordinates({ db, csvPath: file }), /rejected/);
  assert.equal(parseCoord('50garbage', -90, 90), null);
  assert.equal(parseCoord('', -90, 90), null);
  assert.equal(parseCoord('0', -90, 90), 0);
});
test('full statistical rows retain n, confidence intervals and FDR as release evidence', async () => {
  const statements = [];
  const db = { query: async (sql, values) => { statements.push({ sql, values }); return { rows: [{ id: 1 }] }; } };
  const importer = new Aggregator({ db, releaseManifest: { dataset_release_id: 'release-test' } });
  const row = { age: '30-44', risky_crossing: '0', risky_crossing_n: '50', risky_crossing_n_clusters: '7', risky_crossing_ci_low: '0', risky_crossing_ci_high: '0.1', q_value_bh: '0.5' };
  await importer.processStatsFile('age_stats.csv', [row]);
  const snapshot = statements.find(({ sql }) => sql.startsWith('INSERT INTO dataset_statistics'));
  assert.equal(snapshot.values[0], 'release-test');
  assert.deepEqual(JSON.parse(snapshot.values[3]), row);
  assert.ok(statements.findIndex(({ sql }) => sql.startsWith('DELETE FROM dataset_statistics')) < statements.indexOf(snapshot));
});
test('invalid UTF-8 fails before any database writes', async t => {
  const { file } = temporary(t);
  fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0x61]));
  await assert.rejects(() => Aggregator.readCSV(file), /not valid UTF-8/);
});
test('pandas float boolean tokens are accepted while invalid text is rejected', () => {
  assert.equal(Aggregator.safeBoolean('1.0'), true);
  assert.equal(Aggregator.safeBoolean('0.0'), false);
  assert.equal(Aggregator.safeBoolean('nan'), null);
  assert.throws(() => Aggregator.safeBoolean('unrecognized-value'), /Invalid boolean/);
});
test('the producer labels Day, Evening and Night are imported; only Day is daylight', async () => {
  const inserts = [];
  const importer = new Aggregator({ db: { query: async (sql, values) => { if (sql.startsWith('INSERT')) inserts.push({ sql, values }); return { rows: [] }; } } });
  importer.videoCache.set('abcdefghijk', 7);
  const labels = ['Day', 'Evening', 'Night', '', '1.0', '0'];
  await importer.aggregatePedestrians(labels.map((daytime, index) => ({ link: 'abcdefghijk', track_id: index, daytime })));
  const columns = inserts[0].sql.match(/\((.*?)\)/)[1].split(', ');
  assert.deepEqual(inserts[0].values.filter((_, index) => index % columns.length === columns.indexOf('daytime')),
    [true, false, false, null, true, false]);
  await assert.rejects(() => importer.aggregatePedestrians([{ link: 'abcdefghijk', track_id: 1, daytime: 'Dusk' }]), /Pedestrian import failed/);
});
test('standalone imports cannot bypass an active immutable release', async () => {
  const events = [];
  const db = { query: async sql => { events.push(sql); return { rows: sql.includes('FROM dataset_releases') ? [{ dataset_release_id: 'active' }] : [] }; } };
  await assert.rejects(() => assertStandaloneImportAllowed(db), /active dataset release is immutable/);
  assert.match(events[0], /pg_advisory_xact_lock/);
});
test('legacy audit import is allowed only before any release is active', async () => {
  await assert.doesNotReject(() => assertStandaloneImportAllowed({ query: async () => ({ rows: [] }) }));
});
test('batched inserts keep every row in order and stay below the parameter limit', async () => {
  const statements = [];
  const importer = new Aggregator({ db: { query: async (sql, values) => { statements.push({ sql, values }); return { rows: [] }; } } });
  importer.videoCache.set('abcdefghijk', 7);
  await importer.aggregatePedestrians(Array.from({ length: 1201 }, (_, index) => ({ link: 'abcdefghijk', track_id: index })));
  const inserts = statements.filter(({ sql }) => sql.startsWith('INSERT'));
  assert.equal(inserts.length, 3);
  const tracks = inserts.flatMap(({ sql, values }) => {
    const columns = sql.match(/\((.*?)\)/)[1].split(', ');
    assert.ok(values.length <= 65535);
    assert.equal(sql.match(/\$\d+/g).length, values.length);
    return values.filter((_, index) => index % columns.length === columns.indexOf('track_id'));
  });
  assert.deepEqual(tracks, Array.from({ length: 1201 }, (_, index) => index));
});

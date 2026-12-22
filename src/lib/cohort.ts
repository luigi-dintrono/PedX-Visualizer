import { pool } from '@/lib/database';
import { RequestError } from '@/lib/http';
import { METRICS } from '@/lib/metrics';

// The narrow part of `videos` that the aggregates and the timeline read.
const VIDEO_COLUMNS = [
  'id', 'city_id', 'dataset_release_id', 'analyzed_at', 'recorded_at', 'recording_date_source',
  'aborted_start_rate', 'anticipatory_start_frac', 'cadence_n', 'crossing_speed', 'crossing_time',
  'evasive_event_count', 'grouped_pedestrians', 'hesitation_rate', 'look_before_cross_frac',
  'looked_both_ways_frac', 'mean_headway_s', 'mean_red_exposure_s', 'median_cadence_hz', 'n_social_groups',
  'pet_min_s', 'pet_moderate_conflicts', 'pet_queued_interactions', 'pet_severe_conflicts', 'platoon_frac',
  'total_crossed_pedestrians', 'total_pedestrians', 'total_vehicles', 'vehicle_flow_per_min',
  'vehicle_median_speed_mps', 'vehicle_p85_speed_mps', 'pipeline_version',
];

// Every map, ranking and city card uses this population. Missing flags stay unknown;
// sample sizes count known flags, rather than silently treating unknown as negative.
export function buildCohortQuery(search: URLSearchParams) {
  const values: unknown[] = [];
  const parameter = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const experimental = search.get('includeExperimental') === 'true';
  const allowed = experimental ? ['validated', 'experimental', 'unknown'] : ['validated'];
  const statusValues = parameter(allowed);
  const status = (metric: string) => {
    const definition = METRICS[metric];
    const keys = [...new Set([definition?.validityKey, metric, definition?.property].filter(Boolean))];
    return `COALESCE(${keys.map(key => `v.metric_validity->'${key}'->>'status'`).join(', ')}, 'unknown')`;
  };
  const gate = (metric: string) => `(${status(metric)} = ANY(${statusValues}::text[]))`;
  // Reading a status out of metric_validity is the expensive part of a gate, and the
  // aggregates below repeat each gate many times. Evaluate it once per video instead.
  const gateColumns = new Map<string, string>();
  const allowedVideo = (metric: string) => {
    gateColumns.set(`ok_${metric}`, gate(metric));
    return `v.ok_${metric}`;
  };
  // Opting into experimental measurements never bypasses geographic/completion eligibility.
  const videoWhere = ['v.eligible_for_comparison IS TRUE', "v.analysis_status = 'complete'"];
  videoWhere.push('v.dataset_release_id = (SELECT dataset_release_id FROM dataset_releases WHERE is_active)');
  const pedestrianWhere: string[] = [];
  const cityWhere = ['o.cohort_video_count > 0'];
  const list = (name: string) => (search.get(name) || '').split(',').filter(Boolean);
  const continents = list('continents');
  if (continents.length) videoWhere.push(`c.continent = ANY(${parameter(continents)}::text[])`);
  const countries = list('countries');
  if (countries.length) videoWhere.push(`c.country = ANY(${parameter(countries)}::text[])`);
  const cityId = search.get('cityId');
  if (cityId) {
    if (!/^\d{1,9}$/.test(cityId)) throw new RequestError('cityId must be a numeric city identifier');
    videoWhere.push(`c.id = ${parameter(Number(cityId))}`);
  }
  const analyzedBefore = search.get('analyzedBefore');
  if (analyzedBefore) {
    if (!Number.isFinite(Date.parse(analyzedBefore))) throw new RequestError('Invalid analysis cutoff');
    videoWhere.push(`v.analyzed_at <= ${parameter(analyzedBefore)}::timestamptz`);
  }
  for (const [name, column, source] of [
    ['gender', 'p.gender', 'gender'], ['weather', 'p.weather', 'weather'],
  ]) {
    const selected = list(name);
    if (selected.length) {
      pedestrianWhere.push(`COALESCE(NULLIF(${column}, ''), 'unknown') = ANY(${parameter(selected)}::text[])`);
      // Invalid classifiers are never a basis for a cohort, including experimental mode.
      videoWhere.push(`COALESCE(v.metric_validity->'${source}'->>'status', 'unknown') = ANY(${statusValues}::text[])`);
    }
  }
  const daytime = search.get('daytime');
  if (daytime === 'true' || daytime === 'false') {
    pedestrianWhere.push(`p.daytime IS ${daytime === 'true' ? 'TRUE' : 'FALSE'}`);
    videoWhere.push(`COALESCE(v.metric_validity->'daytime'->>'status', 'unknown') = ANY(${statusValues}::text[])`);
  }
  const columnLists: Record<string, Record<string, string>> = {
    shirtType: { 'short-sleeved': 'short_sleeved_shirt', 'long-sleeved': 'long_sleeved_shirt', vest: 'vest' },
    bottomWear: { shorts: 'shorts', trousers: 'trousers', skirt: 'skirt' },
  };
  for (const [name, columns] of Object.entries(columnLists)) {
    const selected = list(name).map(value => columns[value]).filter(Boolean);
    if (selected.length) {
      pedestrianWhere.push(`(${selected.map(column => `p.${column} IS TRUE`).join(' OR ')})`);
      videoWhere.push(gate('clothing'));
    }
  }
  for (const [name, column] of Object.entries({ riskyCrossing: 'risky_crossing', runRedLight: 'run_red_light', crosswalkUse: 'crosswalk_use_or_not', phoneUse: 'phone_using', backpack: 'backpack', umbrella: 'umbrella', handbag: 'handbag', suitcase: 'suitcase' })) {
    const value = search.get(name);
    if (value === 'true' || value === 'false') {
      pedestrianWhere.push(`p.${column} IS ${value === 'true' ? 'TRUE' : 'FALSE'}`);
      const source = ({ riskyCrossing: 'risky_crossing', runRedLight: 'run_red_light', crosswalkUse: 'crosswalk_usage', phoneUse: 'phone_usage' } as Record<string, string>)[name] || 'belongings';
      videoWhere.push(gate(source));
    }
  }
  for (const [name, column, where] of [
    ['Population', 'c.population_city', videoWhere], ['Age', 'p.age', pedestrianWhere],
    ['CrossingSpeed', 'p.crossing_speed_mps', pedestrianWhere], ['RoadWidth', 'p.avg_road_width', pedestrianWhere],
  ] as const) {
    for (const [prefix, operator] of [['min', '>='], ['max', '<=']]) {
      const raw = search.get(`${prefix}${name}`);
      if (raw !== null) {
        const number = Number(raw);
        if (!Number.isFinite(number) || number < 0) throw new RequestError(`Invalid ${prefix}${name}`);
        where.push(`${column} ${operator} ${parameter(number)}`);
        const source = ({ Age: 'avg_age', CrossingSpeed: 'measured_crossing_speed', RoadWidth: 'road_width' } as Record<string, string>)[name];
        if (source) videoWhere.push(gate(source));
      }
    }
  }
  const vehicleHaving: string[] = [];
  const vehicleColumns = new Set<string>();
  for (const name of ['Car', 'Bus', 'Truck', 'Motorbike', 'Bicycle']) {
    for (const [prefix, operator] of [['min', '>='], ['max', '<=']]) {
      const raw = search.get(`${prefix}${name}`);
      if (raw !== null) {
        const number = Number(raw);
        if (!Number.isSafeInteger(number) || number < 0) throw new RequestError(`Invalid ${prefix}${name}`);
        // An unknown-only flag column has no observed count; it is not a measured zero.
        const vehicle = name.toLowerCase();
        vehicleColumns.add(vehicle);
        vehicleHaving.push(`SUM(p.${vehicle}_known) > 0`);
        vehicleHaving.push(`SUM(p.${vehicle}_true) ${operator} ${parameter(number)}`);
        videoWhere.push(gate('vehicle_type'));
      }
    }
  }
  const flags = Object.entries(METRICS).filter(([, definition]) => definition.flag);
  const flagCounts = (column: string) => [`COUNT(p.${column}) AS ${column}_known`, `COUNT(*) FILTER (WHERE p.${column} IS TRUE) AS ${column}_true`];
  // Sum per-video counts over the videos whose metric passes the validity gate.
  const total = (column: string, metric: string) => `SUM(p.${column}) FILTER (WHERE ${allowedVideo(metric)})`;
  const count = (column: string, metric: string) => `COALESCE(${total(column, metric)}, 0)::int`;
  const mean = (column: string, metric: string) => `${total(`${column}_sum`, metric)} / NULLIF(${total(`${column}_n`, metric)}, 0)`;
  const rates = flags.flatMap(([metric, definition]) => [
    `${count(`${definition.flag}_known`, metric)} AS ${definition.sample}`,
    `${total(`${definition.flag}_true`, metric)}::float / NULLIF(${total(`${definition.flag}_known`, metric)}, 0) AS ${definition.property}`,
  ]);
  const hasPedestrianFilters = pedestrianWhere.length > 0;
  const selectedMetric = search.get('metric');
  if (selectedMetric && !METRICS[selectedMetric]) throw new RequestError('Unknown metric');
  if (selectedMetric && !METRICS[selectedMetric].referenceOnly) videoWhere.push(gate(selectedMetric));
  // A whole-video event count cannot be assigned to a filtered pedestrian subset.
  // Such metrics become unavailable instead of presenting a mismatched denominator.
  const videoMetrics = ['avg_look_before_cross', 'total_severe_conflicts', 'avg_hesitation_rate', 'avg_vehicle_speed', 'total_social_groups', 'look_before_cross_sample', 'vehicle_speed_sample', 'pet_exposure_pedestrians', 'social_dense_pedestrians', 'hesitation_dense_pedestrians', 'severe_conflicts_per_100_ped', 'grouped_pedestrians_dense', 'grouped_pedestrian_share_dense', 'avg_hesitation_rate_dense', 'vehicle_p85_speed', 'mean_headway_s', 'platoon_frac', 'vehicle_flow_per_min', 'flow_videos', 'pet_moderate', 'pet_queued', 'pet_min_s', 'signal_videos', 'anticipatory_start_frac', 'mean_red_exposure_s', 'aborted_start_rate', 'evasive_events', 'looked_both_ways_frac', 'median_cadence_hz', 'cadence_n'];
  const supportedVideoMetrics = videoMetrics.map(column => hasPedestrianFilters ? `NULL::float AS ${column}` : `o.${column}`);
  const pedestrianFilter = pedestrianWhere.map(condition => ` AND ${condition}`).join('');
  const measured = (column: string) => `p.${column} BETWEEN 0.1 AND 4`;
  const matched = hasPedestrianFilters ? 'p.n > 0' : 'TRUE';
  const observations = `SELECT v.city_id,
        COUNT(*) FILTER (WHERE ${matched})::int AS cohort_video_count,
        SUM(p.n)::int AS cohort_pedestrian_count,
        COUNT(*) FILTER (WHERE v.pipeline_version = 'dense_v2' AND ${matched})::int AS dense_videos,
        COUNT(*) FILTER (WHERE v.pipeline_version = 'legacy_1hz' AND ${matched})::int AS legacy_videos,
        COUNT(*) FILTER (WHERE COALESCE(v.pipeline_version, '') NOT IN ('dense_v2', 'legacy_1hz') AND ${matched})::int AS unversioned_videos,
        ${rates.join(',\n        ')},
        ${mean('age', 'avg_age')} AS cohort_age, ${count('age_n', 'avg_age')} AS cohort_age_sample,
        ${mean('walking', 'measured_walking_speed')} AS cohort_walking_speed, ${count('walking_n', 'measured_walking_speed')} AS cohort_walking_sample,
        ${mean('crossing', 'measured_crossing_speed')} AS cohort_crossing_speed, ${count('crossing_n', 'measured_crossing_speed')} AS cohort_crossing_sample,
        ${mean('road_width', 'road_width')} AS cohort_road_width, ${count('road_width_n', 'road_width')} AS cohort_road_width_sample,
        ARRAY_AGG(DISTINCT v.dataset_release_id) FILTER (WHERE v.dataset_release_id IS NOT NULL) AS dataset_release_ids,
        AVG(v.crossing_speed) AS reference_crossing_speed,
        AVG(v.crossing_time) AS reference_crossing_time,
        SUM(v.total_pedestrians) AS tracked_pedestrians,
        AVG(v.vehicle_p85_speed_mps) FILTER (WHERE ${allowedVideo('vehicle_p85_speed_mps')}) AS vehicle_p85_speed,
        AVG(v.mean_headway_s) FILTER (WHERE ${allowedVideo('mean_headway_s')}) AS mean_headway_s,
        AVG(v.platoon_frac) FILTER (WHERE ${allowedVideo('platoon_frac')}) AS platoon_frac,
        AVG(v.vehicle_flow_per_min) FILTER (WHERE ${allowedVideo('vehicle_flow_per_min')}) AS vehicle_flow_per_min,
        COUNT(v.mean_headway_s) FILTER (WHERE ${allowedVideo('mean_headway_s')})::int AS flow_videos,
        SUM(v.pet_moderate_conflicts) FILTER (WHERE ${allowedVideo('pet_moderate_conflicts')}) AS pet_moderate,
        SUM(v.pet_queued_interactions) FILTER (WHERE ${allowedVideo('pet_queued_interactions')}) AS pet_queued,
        MIN(v.pet_min_s) FILTER (WHERE ${allowedVideo('pet_min_s')}) AS pet_min_s,
        COUNT(v.anticipatory_start_frac) FILTER (WHERE ${allowedVideo('anticipatory_start_frac')})::int AS signal_videos,
        AVG(v.anticipatory_start_frac) FILTER (WHERE ${allowedVideo('anticipatory_start_frac')}) AS anticipatory_start_frac,
        AVG(v.mean_red_exposure_s) FILTER (WHERE ${allowedVideo('mean_red_exposure_s')}) AS mean_red_exposure_s,
        AVG(v.aborted_start_rate) FILTER (WHERE ${allowedVideo('aborted_start_rate')}) AS aborted_start_rate,
        SUM(v.evasive_event_count) FILTER (WHERE ${allowedVideo('evasive_event_count')}) AS evasive_events,
        AVG(v.looked_both_ways_frac) FILTER (WHERE ${allowedVideo('looked_both_ways_frac')}) AS looked_both_ways_frac,
        AVG(v.median_cadence_hz) FILTER (WHERE ${allowedVideo('median_cadence_hz')}) AS median_cadence_hz,
        SUM(v.cadence_n) FILTER (WHERE ${allowedVideo('cadence_n')}) AS cadence_n,
        AVG(v.look_before_cross_frac) FILTER (WHERE ${allowedVideo('look_before_cross')}) AS avg_look_before_cross,
        SUM(v.total_crossed_pedestrians) FILTER (WHERE ${allowedVideo('look_before_cross')} AND v.look_before_cross_frac IS NOT NULL) AS look_before_cross_sample,
        SUM(v.pet_severe_conflicts) FILTER (WHERE ${allowedVideo('severe_conflicts')}) AS total_severe_conflicts,
        SUM(v.total_pedestrians) FILTER (WHERE ${allowedVideo('severe_conflicts')} AND v.pet_severe_conflicts IS NOT NULL) AS pet_exposure_pedestrians,
        100.0 * SUM(v.pet_severe_conflicts) FILTER (WHERE ${allowedVideo('severe_conflicts')}) /
          NULLIF(SUM(v.total_pedestrians) FILTER (WHERE ${allowedVideo('severe_conflicts')} AND v.pet_severe_conflicts IS NOT NULL), 0) AS severe_conflicts_per_100_ped,
        AVG(v.hesitation_rate) FILTER (WHERE ${allowedVideo('hesitation_rate')}) AS avg_hesitation_rate,
        AVG(v.hesitation_rate) FILTER (WHERE ${allowedVideo('hesitation_rate')} AND v.pipeline_version = 'dense_v2') AS avg_hesitation_rate_dense,
        SUM(v.total_pedestrians) FILTER (WHERE ${allowedVideo('hesitation_rate')} AND v.pipeline_version = 'dense_v2' AND v.hesitation_rate IS NOT NULL) AS hesitation_dense_pedestrians,
        AVG(v.vehicle_median_speed_mps) FILTER (WHERE ${allowedVideo('vehicle_speed')}) AS avg_vehicle_speed,
        SUM(v.total_vehicles) FILTER (WHERE ${allowedVideo('vehicle_speed')} AND v.vehicle_median_speed_mps IS NOT NULL) AS vehicle_speed_sample,
        SUM(v.n_social_groups) FILTER (WHERE ${allowedVideo('social_groups')}) AS total_social_groups,
        SUM(v.grouped_pedestrians) FILTER (WHERE ${allowedVideo('social_groups')} AND v.pipeline_version = 'dense_v2') AS grouped_pedestrians_dense,
        SUM(v.total_pedestrians) FILTER (WHERE ${allowedVideo('social_groups')} AND v.pipeline_version = 'dense_v2' AND v.n_social_groups IS NOT NULL) AS social_dense_pedestrians,
        SUM(v.grouped_pedestrians) FILTER (WHERE ${allowedVideo('social_groups')} AND v.pipeline_version = 'dense_v2')::float /
          NULLIF(SUM(v.total_pedestrians) FILTER (WHERE ${allowedVideo('social_groups')} AND v.pipeline_version = 'dense_v2' AND v.n_social_groups IS NOT NULL), 0) AS grouped_pedestrian_share_dense
      FROM eligible_videos v CROSS JOIN LATERAL (
        SELECT COUNT(*) AS n, ${flags.flatMap(([, definition]) => flagCounts(definition.flag!)).join(', ')},
          SUM(p.age) AS age_sum, COUNT(p.age) AS age_n,
          SUM(p.walking_speed_mps) FILTER (WHERE ${measured('walking_speed_mps')}) AS walking_sum, COUNT(*) FILTER (WHERE ${measured('walking_speed_mps')}) AS walking_n,
          SUM(p.crossing_speed_mps) FILTER (WHERE ${measured('crossing_speed_mps')}) AS crossing_sum, COUNT(*) FILTER (WHERE ${measured('crossing_speed_mps')}) AS crossing_n,
          SUM(p.avg_road_width) AS road_width_sum, COUNT(p.avg_road_width) AS road_width_n
          ${[...vehicleColumns].flatMap(flagCounts).map(column => `, ${column}`).join('')}
        FROM pedestrians p WHERE p.video_id = v.id${pedestrianFilter}
      ) p GROUP BY v.city_id
      ${hasPedestrianFilters || vehicleHaving.length ? `HAVING SUM(p.n) > 0 ${vehicleHaving.map(condition => `AND ${condition}`).join(' ')}` : ''}`;
  // Every gate multiplies the planner's row estimate down towards 1, so any join it plans
  // as a nested loop over these CTEs is quadratic in the number of videos. Pedestrians are
  // therefore aggregated per video through the video_id index, which stays linear. Routes
  // that need rows join `pedestrians` on video_id with `pedestrianFilter`, and `videos` on
  // id for the wide JSON columns this CTE leaves out.
  const ctes = `WITH eligible_videos AS MATERIALIZED (
      SELECT ${VIDEO_COLUMNS.map(column => `v.${column}`).join(', ')}, c.country, c.continent,
        ${[...gateColumns].map(([name, expression]) => `${expression} AS ${name}`).join(',\n        ')}
      FROM videos v JOIN cities c ON c.id = v.city_id
      WHERE ${videoWhere.join(' AND ')}
    ), observations AS (
      ${observations}
    )`;
  const query = `${ctes} SELECT c.id, c.city, c.country, c.continent, c.latitude, c.longitude,
      c.population_city, c.traffic_mortality, c.literacy_rate, c.gini,
      o.reference_crossing_speed AS avg_crossing_speed, o.reference_crossing_time AS avg_crossing_time,
      c.external_city_id, c.admin1_code,
      o.cohort_video_count AS total_videos, o.cohort_pedestrian_count AS total_pedestrians,
      o.cohort_age AS avg_pedestrian_age, o.cohort_age_sample AS age_sample,
      o.cohort_walking_speed AS avg_measured_walking_speed, o.cohort_walking_sample AS measured_walking_ped_sample,
      o.cohort_crossing_speed AS avg_measured_crossing_speed, o.cohort_crossing_sample AS measured_crossing_sample,
      o.cohort_road_width AS avg_road_width, o.cohort_road_width_sample AS road_width_sample,
      o.cohort_pedestrian_count::float / NULLIF(o.cohort_video_count, 0) AS avg_pedestrians_per_video,
      ${Object.values(METRICS).filter(definition => definition.flag).flatMap(definition => [`o.${definition.property}`, `o.${definition.sample}`]).join(', ')},
      o.dataset_release_ids, o.dense_videos, o.legacy_videos, o.unversioned_videos,
      ${hasPedestrianFilters ? 'NULL::int' : 'o.tracked_pedestrians'} AS tracked_pedestrians
      ${supportedVideoMetrics.length ? `, ${supportedVideoMetrics.join(', ')}` : ''}
      FROM cities c JOIN observations o ON o.city_id = c.id
      WHERE ${cityWhere.join(' AND ')} ORDER BY c.country, c.city, c.id`;
  return { text: query, ctes, values, experimental, hasPedestrianFilters, pedestrianFilter };
}

// One interaction asks several endpoints for the same cohort at the same moment. They share
// the running query. Nothing is kept once it settles, so a response never outlives a release.
const inFlight = new Map<string, ReturnType<typeof queryCohortCities>>();

export function getCohortCities(search: URLSearchParams) {
  const query = buildCohortQuery(search);
  // Rank intervals describe the unfiltered ranking only.
  const ranked = [...search.keys()].every(key => ['metric', 'limit'].includes(key));
  const key = JSON.stringify([query.text, query.values, ranked]);
  let pending = inFlight.get(key);
  if (!pending) {
    pending = queryCohortCities(query, ranked).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}

async function queryCohortCities(query: ReturnType<typeof buildCohortQuery>, ranked: boolean) {
  const wantsIntervals = !query.experimental && !query.hasPedestrianFilters;
  const [result, estimates] = await Promise.all([
    pool.query(query.text, query.values),
    wantsIntervals ? pool.query(`SELECT e.* FROM city_metric_estimates e
      JOIN dataset_releases r ON r.dataset_release_id = e.dataset_release_id AND r.is_active
      JOIN metric_model_runs m ON m.id = e.model_run_id AND m.accepted AND m.dataset_release_id = r.dataset_release_id`) : null,
  ]);
  let intervals = 0;
  if (estimates) {
    const cities = new Map(result.rows.map(row => [Number(row.id), row]));
    for (const estimate of estimates.rows) {
      const definition = METRICS[estimate.metric];
      const row = cities.get(Number(estimate.city_id));
      if (!row || !definition?.flag || !definition.sample) continue;
      if (!Array.isArray(row.dataset_release_ids) || !row.dataset_release_ids.includes(estimate.dataset_release_id)) continue;
      const n = Number(row[definition.sample]);
      if (n !== Number(estimate.n_obs) || Math.abs(Number(row[definition.property]) * n - Number(estimate.n_successes)) > 1e-6) continue;
      const metric = estimate.metric;
      Object.assign(row, { [`${metric}_videos`]: Number(estimate.n_videos), [`${metric}_est`]: Number(estimate.est_mean), [`${metric}_lo`]: Number(estimate.est_low), [`${metric}_hi`]: Number(estimate.est_high) });
      if (ranked) {
        Object.assign(row, { [`${metric}_rank_lo`]: estimate.rank_low, [`${metric}_rank_hi`]: estimate.rank_high, [`${metric}_ranked`]: estimate.ranked_cities });
      }
      intervals++;
    }
  }
  return {
    rows: result.rows,
    scope: query.experimental ? 'Eligible observations with experimental measures; invalid metrics excluded' : 'Eligible observations with validated metrics',
    experimental: query.experimental,
    hasPedestrianFilters: query.hasPedestrianFilters,
    intervalStatus: intervals ? 'current_release' : 'unavailable_pending_current_release_fit',
  };
}

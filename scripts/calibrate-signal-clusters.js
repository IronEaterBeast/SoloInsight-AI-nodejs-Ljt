const fs = require('node:fs');
const { parseArgs } = require('node:util');
const Database = require('better-sqlite3');
const config = require('../config');
const { DAY, weekKey, clusterOptions, clusterSignals, selectEvidence } = require('../signalClusters');

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string', default: config.DB_PATH }, report: { type: 'string' }, signals: { type: 'string' },
    thresholds: { type: 'string', default: '0.70,0.75,0.80,0.85' }, asof: { type: 'string' },
  } });
  const thresholds = values.thresholds.split(',').map((value) => value.trim() ? Number(value) : NaN);
  const now = values.asof === undefined ? Date.now() : Date.parse(values.asof);
  if (!values.report || !values.signals || !Number.isFinite(now) || thresholds.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) {
    throw new Error('Usage: node scripts/calibrate-signal-clusters.js --report report.json --signals signals.json [--db path] [--thresholds 0.70,0.75,0.80,0.85] [--asof ISO-date-time]');
  }
  const sql = new Database(values.db, { readonly: true, fileMustExist: true });
  let rows;
  try {
    const columns = new Set(sql.pragma('table_info(post_signals)').map(({ name }) => name));
    const hasReferenceIndex = Boolean(sql.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'signal_reference_vectors'").get());
    rows = sql.prepare(`SELECT s.id, s.post_id, s.type, s.role, s.task, s.quote, s.alternative,
      ${hasReferenceIndex ? 'COALESCE(v.vector, s.vector)' : 's.vector'} AS vector,
      ${columns.has('side') ? 's.side' : "'buyer'"} AS side,
      ${columns.has('severity') ? 's.severity' : '0'} AS severity,
      ${columns.has('tried') ? 's.tried' : "''"} AS tried,
      p.source_id, p.url, p.crawled_at, src.name AS source_name
      FROM post_signals s JOIN posts p ON p.id = s.post_id LEFT JOIN sources src ON src.id = p.source_id
      ${hasReferenceIndex ? 'LEFT JOIN signal_reference_vectors v ON v.signal_id = s.id' : ''} ORDER BY s.id`).all();
  } finally { sql.close(); }
  const exported = rows.map(({ vector, ...row }) => row);
  const byId = new Map(exported.map((row) => [row.id, row]));
  const week = weekKey(now);
  const inWindow = rows.filter((row) => row.crawled_at >= week - 21 * DAY && row.crawled_at <= now);
  const usable = inWindow.flatMap((row) => {
    try {
      const vector = JSON.parse(row.vector);
      return Array.isArray(vector) && vector.every(Number.isFinite) && vector.some((n) => n !== 0) ? [{ ...row, vector }] : [];
    } catch { return []; }
  });
  const options = clusterOptions(config, now);
  const results = [...new Set(thresholds)].map((similarity) => {
    const clusters = clusterSignals(usable, { ...options, similarity }).filter((cluster) => cluster.recent > 0)
      .map(({ signal_ids, ...cluster }) => ({ ...cluster, can_synthesize: cluster.eligible,
        evidence: selectEvidence(signal_ids.map((id) => byId.get(id)), 5) }));
    return { similarity, cluster_count: clusters.length, synthesizable_count: clusters.filter((item) => item.can_synthesize).length, clusters };
  });
  const write = (path, data) => fs.writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  write(values.signals, exported);
  write(values.report, { week, as_of: now, min_posts: options.minPosts, min_sources: options.minSources, exported: exported.length,
    in_window: inWindow.length, clustered_vectors: usable.length, skipped_vectors: inWindow.length - usable.length, results });
}

try { main(); } catch (err) { console.error(err.message); process.exitCode = 1; }

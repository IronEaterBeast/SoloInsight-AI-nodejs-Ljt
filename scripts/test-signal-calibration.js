const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-calibration-'));
const file = path.join(dir, 'fixture.sqlite');
const report = path.join(dir, 'report.json');
const signals = path.join(dir, 'signals.json');
try {
  const sql = new Database(file);
  sql.exec(`CREATE TABLE sources (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, source_id INTEGER, url TEXT, crawled_at INTEGER);
    CREATE TABLE post_signals (id INTEGER PRIMARY KEY, post_id INTEGER, type TEXT, role TEXT, task TEXT, quote TEXT, alternative TEXT, vector TEXT);
    INSERT INTO sources VALUES (1, 'Source A'), (2, 'Source B');`);
  const now = '2026-11-24T12:00:00+08:00';
  for (const [index, vector] of ['[1,0]', '[1,0]', '[0.78,0.6257795]', null].entries()) {
    const id = index + 1;
    sql.prepare('INSERT INTO posts VALUES (?, ?, ?, ?)').run(id, 1 + index % 2, `https://fixture.test/${id}`, Date.parse(now));
    sql.prepare('INSERT INTO post_signals VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, id, index === 0 ? 'paid_request' : 'pain', 'merchant', 'reconcile', `Quote ${id}`, 'unknown', vector);
  }
  sql.close();
  const before = fs.readFileSync(file);
  execFileSync(process.execPath, [path.join(__dirname, 'calibrate-signal-clusters.js'), '--db', file, '--report', report, '--signals', signals, '--asof', now], {
    env: { ...process.env, SIGNAL_CLUSTER_MIN_POSTS: '3', SIGNAL_CLUSTER_MIN_SOURCES: '2' },
  });
  const data = JSON.parse(fs.readFileSync(report));
  assert.equal(data.skipped_vectors, 1);
  assert.deepEqual(data.results.map((row) => [row.cluster_count, row.synthesizable_count]), [[1, 1], [1, 1], [2, 0], [2, 0]]);
  assert.equal(data.results[0].clusters[0].evidence[0].quote, 'Quote 1');
  const exported = JSON.parse(fs.readFileSync(signals));
  assert.equal(exported.length, 4);
  assert.equal(exported[0].source_name, 'Source A');
  assert.equal(exported[0].url, 'https://fixture.test/1');
  assert.ok(!('vector' in exported[0]));
  assert.deepEqual(fs.readFileSync(file), before);
} finally {
  for (const name of [file, report, signals]) if (fs.existsSync(name)) fs.unlinkSync(name);
  fs.rmdirSync(dir);
}
console.log('Read-only signal calibration assertions passed.');

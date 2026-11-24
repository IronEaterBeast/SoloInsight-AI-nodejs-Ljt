const fs = require('node:fs');
const { parseArgs } = require('node:util');
const Database = require('better-sqlite3');
const config = require('../config');
const { validateSignals, extractSignals, signalEndpoint } = require('../signalExtractor');

async function main() {
  const { values: args } = parseArgs({ options: {
    db: { type: 'string', default: config.DB_PATH }, input: { type: 'string' }, output: { type: 'string' },
    limit: { type: 'string', default: '100' }, live: { type: 'boolean' }, endpoint: { type: 'string' },
  } });
  const limit = Number(args.limit);
  if (!args.input || !args.output || !Number.isSafeInteger(limit) || limit < 1) throw new Error('Usage: node scripts/extract-post-signals.js --input bodies.jsonl --output report.json [--db path] [--limit 100] [--live] [--endpoint id]');
  const input = new Map();
  for (const line of fs.readFileSync(args.input, 'utf8').split(/\r?\n/).filter((line) => line.trim())) {
    const row = JSON.parse(line);
    const key = row.post_id ?? row.url;
    if (!(Number.isSafeInteger(key) && key > 0) && !(typeof key === 'string' && key)) throw new Error('Input needs a post_id or url');
    if (input.has(key)) throw new Error('Duplicate input post');
    input.set(key, row);
  }
  const sql = new Database(args.db, { readonly: true, fileMustExist: true });
  let posts;
  try {
    const byId = sql.prepare('SELECT id, url, title FROM posts WHERE id = ?');
    const byUrl = sql.prepare('SELECT id, url, title FROM posts WHERE url = ?');
    posts = [...input.keys()].slice(0, limit).map((key) => ({ key, post: (typeof key === 'number' ? byId : byUrl).get(key) }));
  } finally { sql.close(); }
  const endpoint = args.live ? signalEndpoint(args.endpoint) : null;
  if (args.live && !endpoint) throw new Error('signal_endpoint_unavailable');
  const output = fs.openSync(args.output, 'wx');
  const rows = [];
  try {
    for (const { key, post } of posts) {
      const record = input.get(key), row = { key, ...post };
      const content = typeof record.content === 'string' ? record.content.slice(0, config.MAX_CONTENT_CHARS) : '';
      if (!post) row.status = 'post_not_found';
      else if (!content.trim()) row.status = 'missing_content';
      else if (!args.live && !record.response) row.status = 'missing_fixture';
      else {
        try {
          const result = args.live ? await extractSignals({ ...post, content, endpoint }) : validateSignals(record.response, content);
          Object.assign(row, result, { status: 'ok' });
        } catch (err) { row.status = 'extraction_failed'; row.code = err.status || err.code || err.name; }
      }
      rows.push(row);
    }
    fs.writeFileSync(output, JSON.stringify({ mode: args.live ? 'live' : 'fixture', rows }, null, 2) + '\n');
  } finally { fs.closeSync(output); }
  console.log(`Exported ${rows.length} rows (${rows.filter((row) => row.status === 'ok').length} extracted).`);
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exitCode = 1; });

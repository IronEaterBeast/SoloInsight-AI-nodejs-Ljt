const assert = require('node:assert/strict');
const { once } = require('node:events');
const { gzipSync } = require('node:zlib');
const Database = require('better-sqlite3');
const express = require('express');
const { createTrendsStore } = require('../trendsStore');
const { createTrends } = require('../trends');
const { createTrendsClient } = require('../trendsClient');
const { parseRising, calendarDay, windowDates } = require('../trendsResults');
const sandbox = require('./fixtures/trends-sandbox.json');
const features = require('./fixtures/trends-sandbox-features.json');

const now = Date.parse('2026-12-01T17:00:00Z');
const catalog = {
  categories: [{ category_code: 8, category_name: 'Games' }, { category_code: 5, category_name: 'Computers' }],
  locations: [{ location_code: 2840, location_name: 'United States' }],
};
const related = [
  { query: 'where to buy solar power bank', value: 'Breakout' },
  { query: 'solar power bank', value: 125 },
  { query: 'buy solar power bank online', value: '+1,250%' },
  { query: 'Where to Buy Solar Power Bank', value: 10 },
  { query: 'manual review', value: 'unknown' },
  { query: 'blocked term', value: '500' },
];

function taskPayload(id, tag) {
  const data = structuredClone(features);
  const task = data.tasks[0];
  task.id = id;
  task.data.tag = tag;
  const item = task.result.flatMap((row) => row.items).find((row) => row.type === 'google_trends_queries_list');
  item.data.rising = related;
  item.data.top = [{ query: 'ignore top', value: 100 }];
  return data;
}

async function test() {
  assert.deepEqual(parseRising(sandbox.tasks[0]), []);
  assert.deepEqual(parseRising(features.tasks[0]), []);
  assert.equal(calendarDay(now), '2026-12-02');
  assert.deepEqual(windowDates(7, now), ['2026-11-25', '2026-12-01']);
  const testTask = taskPayload(sandbox.tasks[0].id).tasks[0];
  const parsed = parseRising(testTask);
  assert.equal(parsed.length, 5);
  assert.deepEqual(parsed.map((row) => row.growth), [null, 125, 1250, null, 500]);
  assert.equal(parsed[0].score, 100);
  assert.equal(parsed[3].score, 0);
  const lookupCalls = [];
  const provider = createTrendsClient({ DATAFORSEO_LOGIN: 'test', DATAFORSEO_PASSWORD: 'test' }, async (url, options) => {
    const path = new URL(url).pathname;
    lookupCalls.push(path);
    assert.equal(options.method, 'GET');
    return Response.json({ status_code: 20000, tasks: [{ status_code: 20000,
      result: path.endsWith('/categories') ? catalog.categories : catalog.locations }] });
  });
  await Promise.all([provider.catalog(), provider.catalog()]);
  assert.equal(lookupCalls.length, 2);

  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const store = createTrendsStore(db);
  const [seed] = store.seeds();
  assert.equal(seed.keyword, 'buy');
  const submitted = [];
  const fakeTasks = new Map();
  const client = {
    configured: true,
    catalog: async () => catalog,
    submit: async (task) => {
      submitted.push(task);
      const id = `00000000-0000-0000-0000-${String(submitted.length).padStart(12, '0')}`;
      fakeTasks.set(id, taskPayload(id, task.tag));
      if (submitted.length === 2) throw new Error('Simulate a timeout after receipt');
      return { body: { tasks: [{ id, status_code: 20100, cost: 0.0027 }] } };
    },
    tasksReady: async () => ({ body: { tasks: [{ status_code: 20000, result: [...fakeTasks].map(([id, body]) => ({ id, tag: body.tasks[0].data.tag })) }] } }),
    fetchTask: async (id) => ({ raw: Buffer.from(JSON.stringify(fakeTasks.get(id))) }),
  };
  let rolls = now;
  const env = { TRENDS_CALLBACK_SECRET: 'test-secret-000000000000000000', TRENDS_CALLBACK_BASE_URL: 'https://trends.example.invalid',
    TRENDS_CALLBACK_PORT: '4010', TRENDS_DAILY_TASK_LIMIT: '2', TRENDS_TOTAL_BUDGET_USD: '0.0054' };
  const { createCallbackApp } = require('../trends');
  // Use an ephemeral loopback port for the HTTP tests. No external service is contacted.
  const callback = createCallbackApp(store, env.TRENDS_CALLBACK_SECRET).listen(0, '127.0.0.1');
  await once(callback, 'listening');
  env.TRENDS_CALLBACK_PORT = String(callback.address().port);
  await new Promise((resolve) => callback.close(resolve));
  const trends = createTrends({ store, env, client, clock: () => rolls, hardRejectRules: () => [{ keyword: 'blocked term' }] });
  const callbacks = trends.startCallback(4000);
  await once(callbacks, 'listening');
  const app = express();
  app.use(express.json());
  app.use('/api/trends', trends.router);
  const main = app.listen(0, '127.0.0.1');
  await once(main, 'listening');
  const base = `http://127.0.0.1:${main.address().port}`;
  const cbBase = `http://127.0.0.1:${callbacks.address().port}`;
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const res = await fetch(`${base}/api/trends${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  try {
    const selection = { seedIds: [seed.id], categories: [8, 5], windows: [7], location: 2840 };
    const { data: preview } = await api('/preview', selection);
    assert.deepEqual([preview.count, preview.tasks, preview.estimated, preview.reasons], [2, 2, 5400, []]);
    assert.equal((await api('/submit', { ...selection, quote: preview.quote })).status, 400);
    const { data: sent } = await api('/submit', { ...selection, quote: preview.quote, confirm: true });
    assert.deepEqual(sent, { pending: 1, rejected: 0, uncertain: 1 });
    assert.deepEqual(submitted.map((task) => task.keywords), [['buy'], ['buy']]);
    assert.deepEqual(submitted.map((task) => task.category_code), [5, 8]);
    assert.equal(submitted[0].location_code, 2840);
    assert.equal(submitted[0].date_from, '2026-11-25');
    const { data: duplicate } = await api('/preview', selection);
    assert.equal(duplicate.tasks, 0);
    const next = { ...selection, windows: [30] };
    const { data: limited } = await api('/preview', next);
    assert.ok(limited.reasons.includes('超出每日任务数上限'));
    assert.equal((await api('/submit', { ...next, quote: limited.quote, confirm: true })).status, 400);
    rolls += 86_400_000;
    const { data: budget } = await api('/preview', selection);
    assert.ok(budget.reasons.includes('超出累计预算上限'));
    assert.ok(!budget.reasons.includes('超出每日任务数上限'));
    assert.equal(submitted.length, 2);
    const id = [...fakeTasks.keys()][0];
    const cbPath = new URL(submitted[0].postback_url.replace('$id', id));
    const path = cbPath.pathname + cbPath.search;
    assert.equal((await fetch(`${base}${path}`, { method: 'POST' })).status, 404);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.equal((await fetch(`${cbBase}${path}`, { method })).status, 404);
    assert.equal((await fetch(`${cbBase}/api/trends/seeds`)).status, 404);
    assert.equal((await fetch(`${cbBase}/cb/wrong${cbPath.search}`, { method: 'POST' })).status, 404);
    let res = await fetch(`${cbBase}${path}`, { method: 'POST', body: 'invalid JSON' });
    assert.equal(res.status, 422);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM trends_raw_results').get().count, 1);
    const gz = gzipSync(JSON.stringify(fakeTasks.get(id)));
    for (const headers of [{ 'Content-Encoding': 'gzip' }, { 'Content-Type': 'application/octet-stream' }]) {
      res = await fetch(`${cbBase}${path}`, { method: 'POST', body: gz, headers });
      assert.equal(res.status, 200);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM trends_raw_results').get().count, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM trends_queries').get().count, 5);
    const { data: beforeRecovery } = await api('/results?category=8');
    assert.equal(beforeRecovery.total, 0);
    const { data: recovered } = await api('/recover', {});
    assert.equal(recovered.completed, 1);
    const { data: games } = await api('/results?category=8');
    assert.equal(games.total, 5);
    assert.equal(games.candidates.length, 1);
    assert.equal(games.candidates[0].members.length, 3);
    assert.ok(games.rows.some((row) => row.query === 'blocked term'));
    const { data: computers } = await api('/results?category=5');
    assert.equal(computers.total, 5);
    assert.ok(computers.rows.every((row) => row.task_id === id));
    assert.equal((await api(`/seeds/${seed.id}`, { keyword: 'new seed', enabled: false }, 'PUT')).status, 200);
    assert.equal((await api('/preview', selection)).status, 400);
    await api(`/seeds/${seed.id}`, undefined, 'DELETE');
    assert.equal(createTrendsStore(db).seeds().length, 0);
    const { data: tasks } = await api('/tasks');
    assert.ok(tasks.rows.every((row) => row.seed === 'buy' && row.status === 'completed'));
    assert.equal(tasks.rows.find((row) => row.task_id === id).actual_cost, 2700);
    assert.equal(tasks.spending.used, 5400);
    assert.ok(!JSON.stringify(tasks).includes(env.TRENDS_CALLBACK_SECRET));
    console.log('Google Trends tests passed');
  } finally {
    await Promise.all([callbacks, main].map((server) => new Promise((resolve) => server.close(resolve))));
    db.close();
  }
}

test().catch((error) => { console.error(error); process.exitCode = 1; });

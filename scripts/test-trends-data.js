const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTrendsStore } = require('../trendsStore');
const { normalize } = require('../trendsResults');

const db = new Database(':memory:');
const store = createTrendsStore(db);
const { data } = store;
const limits = { daily: 100, budget: 1_000_000, unit: 2700 };
const special = `<b>茶 & % + # / ? , '</b>`;

function collect(id, day, seed, category, location, duration, entries) {
  const [task] = store.reserve([{
    seed, seed_key: normalize(seed), category_code: category, category_name: category === 1 ? 'Games' : 'News',
    location_code: location, location_name: location ? 'United States' : 'Global',
    date_from: duration === 30 ? '2026-10-09' : '2026-11-01', date_to: '2026-11-07',
  }], limits, Date.UTC(2026, 10, day));
  store.recordSubmission(task.ref, { id, status: 'pending', cost: 2700 });
  const raw = Buffer.from(JSON.stringify({ tasks: [{ id, status_code: 20000, result: [{ items: [
    { type: 'google_trends_queries_list', data: { rising: entries.map(([query, value]) => ({ query, value })) } },
  ] }] }] }));
  assert.equal(store.ingest(id, task.ref, raw, 'test').added, entries.length);
}

collect('one', 8, 'Buy', 1, 0, 7, [['Ｒａｉｄ  Pass', 100], ['Tie low', 99], [special, 'Breakout'], ['Percent %', 'Other']]);
collect('two', 9, 'Shop', 2, 2840, 30, [['raid pass', 30], ['News only', 4]]);
assert.equal(data.getPreferences().baseline, 'osrs gold');
assert.deepEqual(data.list({}).rows.map((row) => row.query), [special, 'Ｒａｉｄ  Pass', 'Tie low', 'News only', 'Percent %']);
assert.deepEqual(data.list({ sort: 'growth' }).rows.map((row) => row.query), data.list({}).rows.map((row) => row.query));
assert.deepEqual(data.list({ sort: 'recent' }).rows.slice(0, 2).map((row) => row.query), ['Ｒａｉｄ  Pass', 'News only']);
const raid = data.list({ search: ' RAID   pass ' }).rows[0];
assert.equal(raid.appearances, 2);
assert.equal(raid.value, '100');
assert.deepEqual(raid.seeds, ['Buy', 'Shop']);
assert.deepEqual(raid.categories, ['Games', 'News']);
assert.deepEqual(raid.locations, ['Global', 'United States']);
assert.deepEqual(raid.windows, ['2026-10-09 至 2026-11-07', '2026-11-01 至 2026-11-07']);
assert.deepEqual([raid.date_from, raid.date_to, raid.last_seen], ['2026-11-01', '2026-11-07', Date.UTC(2026, 10, 9)]);
for (const filter of [{ category: 2 }, { seed: 'shop' }, { location: 2840 }, { days: 30 }]) {
  const { rows, total } = data.list(filter);
  assert.equal(total, 2);
  assert.equal(rows[0].query, 'raid pass');
  assert.equal(rows[0].appearances, 1);
  assert.equal(rows[0].value, '30');
}
assert.equal(data.list({ location: '0', minScore: '100' }).total, 1);
assert.deepEqual(data.list({ search: '%' }).rows.map((row) => row.query), [special, 'Percent %']);
assert.equal(data.list({ category: 2, location: 0 }).total, 0);
assert.deepEqual(data.filters().seeds, [{ value: 'buy', label: 'Buy' }, { value: 'shop', label: 'Shop' }]);
assert.throws(() => data.list({ sort: 'invalid' }));

const baseline = 'OSRS 金 + &,?';
const defaultOpening = '请帮我分析以下关键词有创业方向，或者建立网站通过seo和adsense赚钱的机会吗：';
assert.match(data.list({}).rows[0].links.global, /,osrs%20gold&date=/);
assert.equal(data.getPreferences().opening, defaultOpening);
data.savePreferences({ baseline, opening: 'Test opening:' });
assert.deepEqual(createTrendsStore(db).data.getPreferences(), { baseline, opening: 'Test opening:' });
const { links } = data.list({}).rows[0];
for (const [region, url] of Object.entries(links)) {
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, 'https://trends.google.com/trends/explore');
  assert.equal(parsed.searchParams.get('geo'), region === 'us' ? 'US' : null);
  assert.equal(parsed.searchParams.get('date'), '2026-11-01 2026-11-07');
  assert.deepEqual(parsed.search.match(/^\?q=([^&]+)/)[1].split(',').map(decodeURIComponent), [special, baseline]);
  assert.match(parsed.search, /%26.*%25.*%2B.*%23.*%2F.*%3F.*%2C.*%27/);
}

data.saveStatus({ key: normalize(special), status: 'ignored' });
data.saveStatus({ key: 'raid pass', status: 'favorite' });
const filler = Array.from({ length: 54 }, (_, index) => [`Filler ${String(index).padStart(2, '0')}`, 1]);
collect('three', 10, 'Another', 1, 0, 7, [[special, 'Breakout'], ['Raid Pass', 20], ['Two\nlines', 2], ...filler]);
assert.equal(data.list({ status: 'ignored' }).rows[0].appearances, 2);
assert.equal(createTrendsStore(db).data.list({ search: special }).total, 0);
assert.equal(data.list({ status: 'favorite' }).rows[0].appearances, 3);
assert.equal(data.list({ status: 'normal', search: 'raid' }).total, 0);
const first = data.list({});
const second = data.list({ page: 2 });
assert.equal(first.total, 59);
assert.equal(first.rows.length, 50);
assert.equal(second.rows.length, 9);
assert.equal(new Set([...first.rows, ...second.rows].map((row) => row.query_key)).size, first.total);
assert.equal(data.list({ page: 3 }).rows.length, 0);

assert.deepEqual(data.prompt({ status: 'all', page: 2, limit: 2 }), { count: 2, text: 'Test opening:\nＲａｉｄ  Pass\nTie low' });
assert.deepEqual(data.prompt({ status: 'ignored', limit: 1 }), { count: 0, text: 'Test opening:' });
assert.deepEqual(data.prompt({ category: 2, sort: 'recent', limit: 1, includeDetails: true, opening: 'Custom' }),
  { count: 1, text: 'Custom\nraid pass（增长：30；类别：News）' });
assert.equal(data.prompt({ search: 'two lines' }).text, 'Test opening:\nTwo lines');
assert.equal(data.prompt({}).count, 50);
assert.throws(() => data.prompt({ limit: 501 }));
data.savePreferences({ opening: null });
assert.equal(data.getPreferences().opening, defaultOpening);
data.saveStatus({ key: normalize(special), status: 'normal' });
assert.equal(data.list({}).rows[0].query, special);
assert.equal(store.spending(Date.UTC(2026, 10, 10)).actual, 8100);
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trends_raw_results').get().n, 3);
db.close();
console.log('Google Trends data tests passed');

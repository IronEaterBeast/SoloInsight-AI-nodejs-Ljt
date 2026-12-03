const { normalize, WINDOWS } = require('./trendsResults');

const PAGE_SIZE = 50;
const PROMPT_LIMIT = 500;
const defaults = {
  baseline: 'osrs gold',
  opening: '请帮我分析以下关键词有创业方向，或者建立网站通过seo和adsense赚钱的机会吗：',
};
const statuses = ['normal', 'favorite', 'ignored'];
const rankOrder = 'score DESC, breakout DESC, growth DESC';
const orders = new Map([
  ['score', `${rankOrder}, last_seen DESC`],
  ['growth', 'breakout DESC, growth DESC, score DESC, last_seen DESC'],
  ['recent', `last_seen DESC, ${rankOrder}`],
]);
const windowDays = 'CAST(julianday(t.date_to) - julianday(t.date_from) AS INTEGER) + 1';

function boundedInteger(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(String(value)) ||
      !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
    throw new Error(`请输入 ${min}–${max} 之间的整数`);
  }
  return Number(value);
}

function readText(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new Error(`请输入 1–${max} 个字符的文本`);
  }
  return value.trim();
}

function comparisonLinks(row, baseline) {
  const encode = (text) => encodeURIComponent(text.toWellFormed())
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const global = `https://trends.google.com/trends/explore?q=${encode(row.query)},${encode(baseline)}` +
    `&date=${encode(`${row.date_from} ${row.date_to}`)}`;
  return { global, us: `${global}&geo=US` };
}

function createTrendsDataStore(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS trends_queries_key ON trends_queries(query_key);
    CREATE TABLE IF NOT EXISTS trends_word_status (
      query_key TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL CHECK (status IN ('favorite', 'ignored'))
    );
    CREATE TABLE IF NOT EXISTS trends_data_preferences (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  `);
  const preferenceRows = db.prepare('SELECT key, value FROM trends_data_preferences');
  const getPreferences = () => ({ ...defaults, ...Object.fromEntries(preferenceRows.all().map(({ key, value }) => [key, value])) });
  const setPreference = db.prepare(`INSERT INTO trends_data_preferences VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const clearPreference = db.prepare('DELETE FROM trends_data_preferences WHERE key = ?');
  const savePreferences = db.transaction((input) => {
    for (const [key, max] of [['baseline', 200], ['opening', 4000]]) {
      if (!Object.hasOwn(input, key)) continue;
      if (input[key] === null) clearPreference.run(key);
      else setPreference.run(key, readText(input[key], max));
    }
    return getPreferences();
  });
  const knownWord = db.prepare('SELECT 1 FROM trends_queries WHERE query_key = ? LIMIT 1');
  const setWordStatus = db.prepare(`INSERT INTO trends_word_status VALUES (?, ?)
    ON CONFLICT(query_key) DO UPDATE SET status = excluded.status`);
  const clearWordStatus = db.prepare('DELETE FROM trends_word_status WHERE query_key = ?');
  function saveStatus({ key, status }) {
    if (typeof key !== 'string' || !statuses.includes(status) || !knownWord.get(key)) throw new Error('无效的关键词或状态');
    if (status === 'normal') clearWordStatus.run(key);
    else setWordStatus.run(key, status);
    return { status };
  }

  function select(input, forPrompt) {
    const status = input.status ?? 'visible';
    if (!['visible', 'all', ...statuses].includes(status)) throw new Error('无效的状态筛选');
    const order = orders.get(input.sort ?? 'score');
    if (!order) throw new Error('无效的排序');
    const page = forPrompt ? 1 : boundedInteger(input.page, 1, 1, 1_000_000);
    const limit = forPrompt ? boundedInteger(input.limit, 50, 1, PROMPT_LIMIT) : PAGE_SIZE;
    const params = {
      category: boundedInteger(input.category, null, 0, Number.MAX_SAFE_INTEGER),
      seed: input.seed == null || input.seed === '' ? null : input.seed,
      location: boundedInteger(input.location, null, 0, Number.MAX_SAFE_INTEGER),
      days: boundedInteger(input.days, null, 1, Math.max(...WINDOWS)),
      search: typeof input.search === 'string' ? normalize(input.search) : '',
      minScore: boundedInteger(input.minScore, 0, 0, 100), status, excludeIgnored: Number(forPrompt),
    };
    if (params.seed !== null && typeof params.seed !== 'string') throw new Error('无效的种子词');
    const matched = `WITH matched AS (
      SELECT q.query_key, q.query, q.value, q.score, q.growth, q.breakout, q.task_id,
        t.seed, t.category_name, t.location_name, t.date_from, t.date_to, t.created_at,
        COALESCE(s.status, 'normal') AS status
      FROM trends_queries q JOIN trends_tasks t USING(task_id) LEFT JOIN trends_word_status s USING(query_key)
      WHERE (@category IS NULL OR t.category_code = @category) AND (@seed IS NULL OR t.seed_key = @seed)
        AND (@location IS NULL OR t.location_code = @location) AND (@days IS NULL OR ${windowDays} = @days)
        AND instr(q.query_key, @search) > 0 AND q.score >= @minScore
        AND (@status = 'all' OR (@status = 'visible' AND s.status IS NOT 'ignored') OR COALESCE(s.status, 'normal') = @status)
        AND (NOT @excludeIgnored OR s.status IS NOT 'ignored')
    )`;
    const rows = db.prepare(`${matched}, ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY query_key ORDER BY ${rankOrder}, created_at DESC, task_id) AS rank,
        MAX(created_at) OVER (PARTITION BY query_key) AS last_seen, COUNT(*) OVER (PARTITION BY query_key) AS appearances
      FROM matched
    ), page_rows AS (
      SELECT * FROM ranked WHERE rank = 1 ORDER BY ${order}, query_key LIMIT @limit OFFSET @offset
    ), sources AS (
      SELECT m.query_key, json_group_array(DISTINCT m.seed ORDER BY m.seed) AS seeds,
        json_group_array(DISTINCT m.category_name ORDER BY m.category_name) AS categories,
        json_group_array(DISTINCT m.location_name ORDER BY m.location_name) AS locations,
        json_group_array(DISTINCT (m.date_from || ' 至 ' || m.date_to) ORDER BY m.date_from, m.date_to) AS windows
      FROM matched m JOIN page_rows p USING(query_key) GROUP BY m.query_key
    )
    SELECT p.query_key, p.query, p.value, p.score, p.date_from, p.date_to, p.last_seen, p.appearances, p.status,
      s.seeds, s.categories, s.locations, s.windows
    FROM page_rows p JOIN sources s USING(query_key) ORDER BY ${order}, query_key`)
      .all({ ...params, limit, offset: (page - 1) * limit })
      .map((row) => ({ ...row, seeds: JSON.parse(row.seeds), categories: JSON.parse(row.categories),
        locations: JSON.parse(row.locations), windows: JSON.parse(row.windows) }));
    const total = forPrompt ? null : db.prepare(`${matched} SELECT COUNT(DISTINCT query_key) AS n FROM matched`).get(params).n;
    return { rows, total, page };
  }

  const filters = () => {
    const choices = (key, label) => db.prepare(`SELECT ${key} AS value, MIN(${label}) AS label FROM trends_tasks t
      WHERE EXISTS (SELECT 1 FROM trends_queries q WHERE q.task_id = t.task_id) GROUP BY ${key} ORDER BY label, value`).all();
    return { categories: choices('category_code', 'category_name'), seeds: choices('seed_key', 'seed'),
      locations: choices('location_code', 'location_name'), windows: WINDOWS };
  };

  function list(input) {
    const result = select(input, false);
    const { baseline } = getPreferences();
    return { ...result, pageSize: PAGE_SIZE, rows: result.rows.map((row) => ({ ...row, links: comparisonLinks(row, baseline) })) };
  }

  function prompt(input) {
    const { rows } = select(input, true);
    const opening = input.opening === undefined ? getPreferences().opening : readText(input.opening, 4000);
    const singleLine = (value) => value.replace(/[\r\n\u2028\u2029]+/g, ' ');
    const lines = rows.map((row) => singleLine(input.includeDetails === true
      ? `${row.query}（增长：${row.value}；类别：${row.categories.join('、')}）` : row.query));
    return { count: lines.length, text: [opening, ...lines].join('\n') };
  }

  return { list, filters, getPreferences, savePreferences, saveStatus, prompt };
}

module.exports = { createTrendsDataStore, PROMPT_LIMIT };

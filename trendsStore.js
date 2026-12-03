const { randomUUID, createHash } = require('node:crypto');
const { calendarDay, normalize, parseRising, clusterCandidates } = require('./trendsResults');
const { hardRejectOpportunity } = require('./opportunityRules');
const { createTrendsDataStore } = require('./trendsData');

const micros = (usd) => Math.round(usd * 1_000_000);
const costOf = (task) => typeof task.cost === 'number' && Number.isFinite(task.cost) && task.cost >= 0 ? micros(task.cost) : null;

function createTrendsStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trends_seeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT, keyword TEXT NOT NULL, seed_key TEXT UNIQUE NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS trends_settings (key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS trends_tasks (
      ref TEXT PRIMARY KEY, task_id TEXT UNIQUE, seed TEXT NOT NULL, seed_key TEXT NOT NULL,
      category_code INTEGER NOT NULL, category_name TEXT NOT NULL,
      location_code INTEGER NOT NULL, location_name TEXT NOT NULL, date_from TEXT NOT NULL, date_to TEXT NOT NULL,
      created_at INTEGER NOT NULL, submit_day TEXT NOT NULL, status TEXT NOT NULL, message TEXT,
      estimate INTEGER NOT NULL, actual_cost INTEGER,
      UNIQUE(seed_key, category_code, location_code, date_from, date_to)
    );
    CREATE INDEX IF NOT EXISTS trends_tasks_day ON trends_tasks(submit_day);
    CREATE INDEX IF NOT EXISTS trends_tasks_category ON trends_tasks(category_code);
    CREATE TABLE IF NOT EXISTS trends_raw_results (
      task_id TEXT NOT NULL REFERENCES trends_tasks(task_id), sha256 TEXT NOT NULL, source TEXT NOT NULL,
      received_at INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY(task_id, sha256)
    );
    CREATE TABLE IF NOT EXISTS trends_queries (
      task_id TEXT NOT NULL REFERENCES trends_tasks(task_id), query_key TEXT NOT NULL, query TEXT NOT NULL,
      value TEXT NOT NULL, growth REAL, breakout INTEGER NOT NULL, score INTEGER NOT NULL,
      PRIMARY KEY(task_id, query_key)
    );
  `);
  db.transaction(() => {
    if (db.prepare("INSERT OR IGNORE INTO trends_settings VALUES ('seeds_initialized')").run().changes) {
      db.prepare("INSERT OR IGNORE INTO trends_seeds(keyword, seed_key, enabled) VALUES ('buy', 'buy', 1)").run();
    }
  }).immediate();

  const exists = db.prepare(`SELECT 1 FROM trends_tasks WHERE seed_key = @seed_key AND category_code = @category_code
    AND location_code = @location_code AND date_from = @date_from AND date_to = @date_to`);
  const taskById = db.prepare('SELECT * FROM trends_tasks WHERE task_id = ?');
  const taskByRef = db.prepare('SELECT * FROM trends_tasks WHERE ref = ?');
  const insert = db.prepare(`INSERT INTO trends_tasks
    (ref, seed, seed_key, category_code, category_name, location_code, location_name, date_from, date_to, created_at, submit_day, status, estimate)
    VALUES (@ref, @seed, @seed_key, @category_code, @category_name, @location_code, @location_name, @date_from, @date_to,
      @created_at, @submit_day, 'reserved', @estimate)`);
  const attach = db.prepare('UPDATE trends_tasks SET task_id = ? WHERE ref = ? AND task_id IS NULL');
  const rawInsert = db.prepare('INSERT OR IGNORE INTO trends_raw_results VALUES (?, ?, ?, ?, ?)');
  const insertQuery = db.prepare('INSERT INTO trends_queries VALUES (@task_id, @key, @query, @value, @growth, @breakout, @score)');
  const total = db.prepare(`SELECT COALESCE(SUM(COALESCE(actual_cost, estimate)), 0) AS used,
    COALESCE(SUM(actual_cost), 0) AS actual, COUNT(CASE WHEN submit_day = ? THEN 1 END) AS today FROM trends_tasks`);
  const reserve = db.transaction((rows, limits, now) => {
    const day = calendarDay(now);
    const spending = total.get(day);
    if (rows.some((row) => exists.get(row))) throw new Error('任务已变化，请重新预览');
    if (spending.today + rows.length > limits.daily) throw new Error('超出每日任务数上限');
    if (spending.used + limits.unit * rows.length > limits.budget) throw new Error('超出累计预算上限');
    return rows.map((row) => {
      const task = { ...row, ref: randomUUID(), created_at: now, submit_day: day, estimate: limits.unit };
      insert.run(task);
      return task;
    });
  });

  function recordSubmission(ref, { id = null, status, cost = null, message = null }) {
    db.prepare(`UPDATE trends_tasks SET task_id = COALESCE(task_id, @id), actual_cost = COALESCE(@cost, actual_cost),
      status = CASE WHEN status IN ('completed', 'parse_error', 'remote_failed') THEN status ELSE @status END,
      message = CASE WHEN status IN ('completed', 'parse_error', 'remote_failed') THEN message ELSE @message END
      WHERE ref = @ref AND (task_id IS NULL OR @id IS NULL OR task_id = @id)`)
      .run({ ref, id, status, cost, message });
  }

  const saveRaw = db.transaction((id, ref, raw, source) => {
    const task = taskById.get(id) || (ref && taskByRef.get(ref));
    if (!task || (ref && task.ref !== ref) || (task.task_id && task.task_id !== id) || task.status === 'rejected') return false;
    if (!task.task_id) attach.run(id, task.ref);
    const hash = createHash('sha256').update(raw).digest('hex');
    rawInsert.run(id, hash, source, Date.now(), raw);
    return true;
  });
  const apply = db.transaction((id, remote, rows) => {
    const task = taskById.get(id);
    if (task.status === 'completed') return 0;
    for (const row of rows) insertQuery.run({ ...row, task_id: id });
    const actual = costOf(remote);
    // task_get reports zero for retrieval, while task_post reports the charge.
    const cost = actual > 0 ? actual : task.actual_cost;
    recordSubmission(task.ref, { id, status: 'completed', cost });
    db.prepare("UPDATE trends_tasks SET status = 'completed', message = NULL WHERE task_id = ?").run(id);
    return rows.length;
  });

  function ingest(id, ref, raw, source) {
    if (!saveRaw.immediate(id, ref, raw, source)) return null;
    const task = taskById.get(id);
    if (task.status === 'completed') return { status: 'completed', added: 0 };
    try {
      const body = JSON.parse(raw.toString('utf8'));
      const remote = body.tasks?.find((entry) => entry.id === id);
      if (!remote || (remote.data?.tag && remote.data.tag !== task.ref)) throw new Error('回调任务不匹配');
      if (remote.status_code !== 20000) {
        if (remote.status_code === 40601 || remote.status_code === 40602) return { status: 'pending', added: 0 };
        recordSubmission(task.ref, { id, status: 'remote_failed', message: `DataForSEO ${remote.status_code}` });
        return { status: 'remote_failed', added: 0 };
      }
      return { status: 'completed', added: apply.immediate(id, remote, parseRising(remote)) };
    } catch {
      db.prepare("UPDATE trends_tasks SET status = 'parse_error', message = '已保存原始响应，解析失败' WHERE task_id = ?").run(id);
      return { status: 'parse_error', added: 0 };
    }
  }

  function saveSeed(id, { keyword, enabled }) {
    if (typeof keyword !== 'string' || !keyword.trim() || keyword.trim().length > 80 || typeof enabled !== 'boolean') {
      throw new Error('请输入 1–80 个字符的种子词并指定启用状态');
    }
    const stmt = id ? db.prepare('UPDATE trends_seeds SET keyword = @keyword, seed_key = @key, enabled = @enabled WHERE id = @id')
      : db.prepare('INSERT INTO trends_seeds(keyword, seed_key, enabled) VALUES (@keyword, @key, @enabled)');
    if (!stmt.run({ id, keyword: keyword.trim(), key: normalize(keyword), enabled: Number(enabled) }).changes) throw new Error('种子词不存在');
  }

  function results(category, page, rules) {
    const rows = db.prepare(`SELECT q.query, q.value, q.score, q.task_id, q.query_key, t.seed, t.location_name, t.date_from, t.date_to
      FROM trends_queries q JOIN trends_tasks t USING(task_id) WHERE t.category_code = ?
      ORDER BY q.score DESC, t.created_at DESC, q.query_key, q.task_id LIMIT 50 OFFSET ?`).all(category, (page - 1) * 50);
    const totalRows = db.prepare(`SELECT COUNT(*) AS n FROM trends_queries q JOIN trends_tasks t USING(task_id)
      WHERE t.category_code = ?`).get(category).n;
    const seen = new Set();
    const candidates = db.prepare(`SELECT q.query, q.query_key, q.score, q.value, t.seed, t.location_name, t.date_from, t.date_to
      FROM trends_queries q JOIN trends_tasks t USING(task_id) WHERE t.category_code = ?
      ORDER BY q.score DESC, t.created_at DESC, q.query_key, q.task_id`).iterate(category);
    const shortlist = [];
    for (const row of candidates) {
      if (shortlist.length >= 200) break;
      if (seen.has(row.query_key)) continue;
      seen.add(row.query_key);
      if (row.score > 0 && !hardRejectOpportunity({ title: row.query }, rules)) shortlist.push(row);
    }
    return { rows, page, total: totalRows, candidates: clusterCandidates(shortlist) };
  }

  return { saveSeed, ingest, recordSubmission, results, data: createTrendsDataStore(db),
    seeds: () => db.prepare('SELECT id, keyword, seed_key, enabled FROM trends_seeds ORDER BY id').all(),
    deleteSeed: (id) => db.prepare('DELETE FROM trends_seeds WHERE id = ?').run(id).changes,
    exists: (row) => Boolean(exists.get(row)), reserve: (...args) => reserve.immediate(...args),
    spending: (now) => total.get(calendarDay(now)),
    ready: (id, ref) => taskById.get(id) || (ref && taskByRef.get(ref)),
    knownPending: () => db.prepare("SELECT task_id FROM trends_tasks WHERE task_id IS NOT NULL AND status IN ('pending', 'reserved', 'parse_error', 'uncertain') ORDER BY created_at").all(),
    history: (category, page) => ({
      rows: db.prepare(`SELECT * FROM trends_tasks WHERE (? IS NULL OR category_code = ?) ORDER BY created_at DESC, rowid DESC LIMIT 50 OFFSET ?`)
        .all(category, category, (page - 1) * 50).map(({ seed_key, ref, ...row }) => row),
      total: db.prepare('SELECT COUNT(*) AS n FROM trends_tasks WHERE (? IS NULL OR category_code = ?)').get(category, category).n,
    }),
    categories: () => db.prepare('SELECT DISTINCT category_code, category_name FROM trends_tasks ORDER BY category_name').all(),
  };
}

module.exports = { createTrendsStore, micros, costOf };

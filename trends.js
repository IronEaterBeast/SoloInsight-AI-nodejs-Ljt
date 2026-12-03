const express = require('express');
const { createHash, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { gunzip } = require('node:zlib');
const { createTrendsClient } = require('./trendsClient');
const { WINDOWS, windowDates } = require('./trendsResults');
const { micros, costOf } = require('./trendsStore');

const rawLimit = 8 * 1024 * 1024;
const unzip = promisify(gunzip);
const taskIdValid = (value) => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

function readSettings(env) {
  const secret = /^[A-Za-z0-9_-]{24,128}$/.test(env.TRENDS_CALLBACK_SECRET || '') ? env.TRENDS_CALLBACK_SECRET : '';
  const url = /^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i.test(env.TRENDS_CALLBACK_BASE_URL || '')
    ? env.TRENDS_CALLBACK_BASE_URL.replace(/\/$/, '') : '';
  const numeric = (key, fallback, valid) => {
    const value = env[key] === undefined ? fallback : Number(env[key]);
    return valid(value) ? value : null;
  };
  const daily = numeric('TRENDS_DAILY_TASK_LIMIT', 100, (n) => Number.isSafeInteger(n) && n >= 0);
  const usd = numeric('TRENDS_TOTAL_BUDGET_USD', 5, (n) => n >= 0 && Number.isSafeInteger(micros(n)));
  const rate = numeric('TRENDS_TASK_ESTIMATE_USD', 0.0027, (n) => micros(n) >= 1 && Number.isSafeInteger(micros(n)));
  const port = numeric('TRENDS_CALLBACK_PORT', 4010, (n) => Number.isInteger(n) && n > 0 && n <= 65535);
  return { secret, url, daily, budget: usd == null ? null : micros(usd), unit: rate == null ? null : micros(rate), port };
}

function createCallbackApp(store, secret) {
  const callback = express();
  callback.disable('x-powered-by');
  callback.enable('strict routing');
  callback.enable('case sensitive routing');
  callback.post('/cb/:secret', (req, res, next) => {
    const candidate = Buffer.from(req.params.secret);
    const expected = Buffer.from(secret);
    if (!expected.length || candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return res.sendStatus(404);
    if (!taskIdValid(req.query.id) || (req.query.ref !== undefined && !taskIdValid(req.query.ref))) return res.sendStatus(400);
    next();
  }, express.raw({ type: () => true, limit: rawLimit }), async (req, res, next) => {
    let raw = req.body;
    if (!Buffer.isBuffer(raw) || !raw.length) return res.sendStatus(400);
    if (raw[0] === 0x1f && raw[1] === 0x8b) {
      try { raw = await unzip(raw, { maxOutputLength: rawLimit }); }
      catch { return res.sendStatus(400); }
    }
    try {
      const result = store.ingest(req.query.id, req.query.ref, raw, 'postback');
      return res.sendStatus(result == null ? 404 : result.status === 'parse_error' ? 422 : 200);
    } catch (error) { next(error); }
  });
  callback.use((_req, res) => res.sendStatus(404));
  callback.use((error, _req, res, _next) => res.sendStatus([400, 413, 415].includes(error.status) ? error.status : 500));
  return callback;
}

function createTrends({ store, hardRejectRules, env = process.env, client = createTrendsClient(env), clock = Date.now }) {
  const limits = readSettings(env);
  const router = express.Router();
  let recovering = false;
  let listenerReady = false;
  const endpoint = (fn) => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: '种子词或任务已存在' });
      if (error.code?.startsWith('SQLITE_')) return res.status(500).json({ error: 'Trends 数据库操作失败' });
      res.status(400).json({ error: error.message });
    }
  };
  function buildPlan(body, catalog, now) {
    const readList = (list) => {
      if (!Array.isArray(list) || !list.length || list.length > 100 || !list.every(Number.isSafeInteger)) {
        throw new Error('请勾选种子词、类别和时间窗（每组最多 100 项）');
      }
      return [...new Set(list)].sort((a, b) => a - b);
    };
    const seedIds = readList(body.seedIds);
    const categoryIds = readList(body.categories);
    const windows = readList(body.windows);
    const count = seedIds.length * categoryIds.length * windows.length;
    if (count > 1000) throw new Error('单次预览最多支持 1000 个组合');
    const enabled = new Map(store.seeds().filter((seed) => seed.enabled).map((seed) => [seed.id, seed]));
    const categories = new Map(catalog.categories.map((item) => [item.category_code, item]));
    const location = body.location === null ? null : catalog.locations.find((item) => item.location_code === body.location);
    if (location === undefined || seedIds.some((id) => !enabled.has(id)) || categoryIds.some((id) => !categories.has(id))
      || windows.some((n) => !WINDOWS.includes(n))) throw new Error('种子、类别、地区或时间窗无效，请刷新后重新选择');
    const rows = [];
    for (const id of seedIds) for (const categoryCode of categoryIds) for (const days of windows) {
      const seed = enabled.get(id);
      const [date_from, date_to] = windowDates(days, now);
      const row = { seed: seed.keyword, seed_key: seed.seed_key, category_code: categoryCode,
        category_name: categories.get(categoryCode).category_name, location_code: location?.location_code ?? -1,
        location_name: location?.location_name ?? '全球', date_from, date_to };
      if (!store.exists(row)) rows.push(row);
    }
    const spending = store.spending(now);
    const estimated = limits.unit === null ? null : rows.length * limits.unit;
    const reasons = [];
    if (!client.configured) reasons.push('缺少 API 凭据');
    if (!limits.url || !listenerReady) reasons.push('请配置 HTTPS 回调域名和本机回调监听');
    if ([limits.daily, limits.unit, limits.budget].includes(null)) reasons.push('费用或限额配置无效');
    if (limits.daily != null && spending.today + rows.length > limits.daily) reasons.push('超出每日任务数上限');
    if (limits.budget != null && estimated != null && spending.used + estimated > limits.budget) reasons.push('超出累计预算上限');
    if (!rows.length) reasons.push('所选组合均已有任务');
    const quote = createHash('sha256').update(JSON.stringify([rows, count, estimated])).digest('hex');
    return { rows, count, estimated, reasons, quote, spending };
  }

  router.get('/catalog', endpoint(() => client.catalog()));
  router.get('/seeds', endpoint(() => ({ rows: store.seeds(), windows: WINDOWS })));
  router.post('/seeds', endpoint((req) => { store.saveSeed(null, req.body); return { ok: true }; }));
  router.put('/seeds/:id', endpoint((req) => { store.saveSeed(Number(req.params.id) || -1, req.body); return { ok: true }; }));
  router.delete('/seeds/:id', endpoint((req) => ({ ok: Boolean(store.deleteSeed(Number(req.params.id))) })));
  router.post('/preview', endpoint(async (req) => {
    const catalog = await client.catalog();
    const { rows, ...preview } = buildPlan(req.body, catalog, clock());
    return { ...preview, tasks: rows.length };
  }));
  router.post('/submit', endpoint(async (req) => {
    if (req.body.confirm !== true || typeof req.body.quote !== 'string') throw new Error('请先预览并确认提交');
    const catalog = await client.catalog();
    const now = clock();
    const { rows, reasons, quote } = buildPlan(req.body, catalog, now);
    if (quote !== req.body.quote) throw new Error('任务已变化，请重新预览');
    if (reasons.length) throw new Error(reasons.join('，'));
    const tasks = store.reserve(rows, limits, now);
    const summary = { pending: 0, rejected: 0, uncertain: 0 };
    for (const task of tasks) {
      let remote;
      try {
        const response = await client.submit({
          keywords: [task.seed], type: 'web', category_code: task.category_code,
          ...(task.location_code === -1 ? {} : { location_code: task.location_code }),
          date_from: task.date_from, date_to: task.date_to,
          item_types: ['google_trends_queries_list'], tag: task.ref,
          postback_url: `${limits.url}/cb/${limits.secret}?id=$id&ref=${task.ref}`,
        });
        remote = response.body.tasks[0];
      } catch {
        // No automatic replay. The provider may already have accepted a timed-out POST.
      }
      const accepted = remote?.status_code === 20100 && taskIdValid(remote.id);
      const rejected = Number.isInteger(remote?.status_code) && remote.status_code !== 20100;
      const status = accepted ? 'pending' : rejected ? 'rejected' : 'uncertain';
      store.recordSubmission(task.ref, { id: accepted ? remote.id : null, status,
        cost: remote ? costOf(remote) : null,
        message: rejected ? `DataForSEO ${remote.status_code}` : status === 'uncertain' ? '提交结果未知，请尝试手动补取' : null });
      summary[status]++;
    }
    return summary;
  }));

  router.post('/recover', endpoint(async () => {
    if (recovering) throw new Error('补取正在运行');
    recovering = true;
    const summary = { completed: 0, pending: 0, errors: 0, readyUnavailable: false };
    try {
      let items = [];
      try {
        const { body } = await client.tasksReady();
        if (body.tasks.some((task) => task.status_code !== 20000)) throw new Error('tasks_ready failed');
        items = body.tasks.flatMap((task) => task.result || []);
      } catch { summary.readyUnavailable = true; }
      const known = new Map(store.knownPending().map(({ task_id }) => [task_id, undefined]));
      for (const entry of items) {
        if (!taskIdValid(entry?.id)) continue;
        const task = store.ready(entry.id, entry.tag);
        if (task && task.status !== 'completed' && (!task.task_id || task.task_id === entry.id)) known.set(entry.id, task.ref);
      }
      for (const [id, ref] of known) {
        try {
          const { raw } = await client.fetchTask(id);
          const result = store.ingest(id, ref, raw, 'task_get');
          if (result?.status === 'completed') summary.completed++;
          else if (result?.status === 'pending') summary.pending++;
          else summary.errors++;
        } catch { summary.errors++; }
      }
      return summary;
    } finally { recovering = false; }
  }));

  const integer = (value) => typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
  router.get('/tasks', endpoint((req) => {
    const category = integer(req.query.category) ? Number(req.query.category) : null;
    const page = integer(req.query.page) ? Math.max(1, Math.min(1_000_000, Number(req.query.page))) : 1;
    return { ...store.history(category, page), page, categories: store.categories(), spending: store.spending(clock()),
      limits: { daily: limits.daily, budget: limits.budget, unit: limits.unit } };
  }));
  router.get('/results', endpoint((req) => {
    if (!integer(req.query.category)) throw new Error('请选择类别');
    const page = integer(req.query.page) ? Math.max(1, Math.min(1_000_000, Number(req.query.page))) : 1;
    return store.results(Number(req.query.category), page, hardRejectRules());
  }));

  router.get('/data/options', endpoint(() => ({ ...store.data.filters(), preferences: store.data.getPreferences() })));
  router.get('/data', endpoint((req) => store.data.list(req.query)));
  router.put('/data/status', endpoint((req) => store.data.saveStatus(req.body)));
  router.put('/data/preferences', endpoint((req) => store.data.savePreferences(req.body)));
  router.post('/data/prompt', endpoint((req) => store.data.prompt(req.body)));

  function startCallback(mainPort) {
    if (!limits.secret || !limits.port) return null;
    if (limits.port === Number(mainPort)) {
      console.error('[Trends] 回调端口与主服务端口冲突');
      return null;
    }
    const server = createCallbackApp(store, limits.secret).listen(limits.port, '127.0.0.1', () => {
      listenerReady = true;
      console.log(`[Trends] 回调监听 127.0.0.1:${limits.port}`);
    });
    server.on('close', () => { listenerReady = false; });
    server.on('error', (err) => console.error(`[Trends] 回调端口启动失败：${err.code}`));
    return server;
  }
  return { router, startCallback };
}

module.exports = { createTrends, createCallbackApp };

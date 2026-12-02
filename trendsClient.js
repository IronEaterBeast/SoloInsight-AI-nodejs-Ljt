const BASE = '/v3/keywords_data/google_trends';
const ORIGIN = 'https://api.dataforseo.com';

function createTrendsClient(env, fetchImpl = fetch) {
  const login = env.DATAFORSEO_LOGIN;
  const password = env.DATAFORSEO_PASSWORD;
  const configured = Boolean(login && password);
  async function request(path, tasks, rawOnly = false) {
    if (!configured) throw new Error('请先配置 DataForSEO API 凭据');
    let response;
    let raw;
    let body;
    try {
      response = await fetchImpl(ORIGIN + BASE + path, {
        method: tasks ? 'POST' : 'GET',
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${login}:${password}`).toString('base64'),
          'Content-Type': 'application/json',
        },
        body: tasks ? JSON.stringify(tasks) : undefined,
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
      });
      raw = Buffer.from(await response.arrayBuffer());
      if (rawOnly && response.ok) return { raw };
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new Error('DataForSEO 请求未获得有效响应');
    }
    if (!response.ok || body.status_code !== 20000 || !Array.isArray(body.tasks)) {
      throw new Error(`DataForSEO 请求失败（HTTP ${response.status} / ${Number(body.status_code) || '未知'}）`);
    }
    return { body, raw };
  }

  let cached;
  let pendingCatalog;
  async function catalog() {
    if (cached && Date.now() < cached.expires) return cached.data;
    if (!pendingCatalog) {
      pendingCatalog = Promise.all(['/categories', '/locations'].map(async (path) => {
        const { body } = await request(path);
        const task = body.tasks[0];
        if (task?.status_code !== 20000 || !Array.isArray(task.result) || !task.result.length) {
          throw new Error('DataForSEO 未返回类别或地区目录');
        }
        return task.result;
      })).then(([categories, locations]) => {
        const data = { categories, locations };
        cached = { data, expires: Date.now() + 24 * 3600_000 };
        return data;
      }).finally(() => { pendingCatalog = null; });
    }
    return pendingCatalog;
  }
  return {
    configured, catalog,
    submit: (task) => request('/explore/task_post', [task]),
    fetchTask: (id) => request(`/explore/task_get/${encodeURIComponent(id)}`, undefined, true),
    tasksReady: () => request('/explore/tasks_ready'),
  };
}

module.exports = { createTrendsClient };

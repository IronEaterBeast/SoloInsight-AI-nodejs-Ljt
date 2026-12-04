const { httpUrl } = require('./extractor');
const { route, id } = require('./routes');

const loopback = /^(localhost|127\.0\.0\.1|\[::1\]|::1|::ffff:127\.0\.0\.1)$/i;
function registerReprocess(router, { store, intake, getSource, getPages, getEndpoint, start, finish,
  setupSse, preflight, launch, close, crawl, send, setActiveTask }) {
  function requireLocal(req, res, next) {
    if (req.get('X-Business-Action') !== 'local' || !loopback.test(req.hostname) || !loopback.test(req.socket.remoteAddress)) {
      return res.status(403).json({ error: '请在本机发起商业重提取' });
    }
    next();
  }
  function endpoint() {
    const selected = getEndpoint();
    if (!selected) throw Object.assign(new Error('没有可用的分析端点'), { status: 409 });
    return selected;
  }
  router.post('/extractions/:id/reextract', requireLocal, route(async (req, res) => {
    const record = store.getExtraction(id(req.params.id));
    if (!record?.text_snapshot?.trim()) throw Object.assign(new Error('没有可用的清洗快照'), { status: 404 });
    const selected = endpoint();
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    const result = await intake({ source: { id: record.source_id, name: record.source_name }, url: record.url,
      endpoint: selected, kind: 'snapshot', fromSnapshot: record, signal: controller.signal });
    if (result.status === 'already_attempted') throw Object.assign(new Error('该来源与 URL 正在提取'), { status: 409 });
    return result;
  }));
  router.post('/recrawl', requireLocal, route(async (req, res) => {
    const source = getSource(id(req.body.sourceId));
    if (!source || !['business', 'mixed'].includes(source.analysis_type)) {
      throw new Error('请选择 business 或 mixed 规则组');
    }
    const target = httpUrl(req.body.url);
    const origins = [source.url, ...getPages(source.id).map(page => page.url)].map(value => httpUrl(value)?.origin);
    if (!target || !origins.includes(target.origin)) throw new Error('URL 必须与该规则组入口同源（协议、主机、端口一致）');
    const selected = endpoint();
    if (!start()) throw Object.assign(new Error('已有采集任务或电源动作执行中'), { status: 409 });
    const task = setupSse(req, res);
    const taskId = setActiveTask(task);
    let session, page;
    let closingPage;
    const closePage = () => page && (closingPage ??= page.close().catch(() => {}));
    const unbind = task.onCancel(closePage);
    send(res, { type: 'started', taskId });
    try {
      session = await launch();
      task.throwIfCanceled();
      const context = session.context || session.page?.context();
      if (!context) throw new Error('未连接可用 Chrome 上下文');
      page = await context.newPage();
      task.throwIfCanceled();
      await preflight({ ...session, page }, [{ sourceId: source.id, sourceName: source.name, url: target.href, mode: 'analyze' }], res, task);
      const result = await intake({ source, url: target.href, endpoint: selected, kind: 'recrawl',
        signal: task.abortController.signal, loadPost: async () => {
          const post = await crawl(page, target.href);
          if (!origins.includes(httpUrl(post.pageUrl || target.href)?.origin)) throw new Error('正文页跳转到了规则组之外');
          return post;
        } });
      send(res, { type: 'done', ...result });
    } catch {
      send(res, { type: 'done', status: task.canceled ? 'canceled' : 'failed',
        error: task.canceled ? undefined : '重抓流程未完成，请检查 Chrome 调试连接及预检页面' });
    } finally {
      unbind();
      await closePage();
      if (session) await close(session).catch(() => {});
      setActiveTask(null);
      finish();
      if (!res.destroyed) res.end();
    }
  }));
}
module.exports = { registerReprocess };

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { chromium } = require('playwright');

test('business SSE, source configuration, dashboard and reprocessing', { timeout: 30000 }, async () => {
  process.env.DB_PATH = ':memory:';
  const db = require('../db');
  const crawler = require('../crawler');
  const name = 'LetterDesk';
  const quote = 'LetterDesk charges $19 per month.';
  const description = 'LetterDesk offers a shared inbox for small teams.';
  const href = 'https://letterdesk.example/';
  let fetches = 0, calls = 0, closed = 0;
  const demandCalls = [];
  require('../singlePostIntake').intakeSinglePost = async ({ post }) => { demandCalls.push(post.url); return { status: 'not_accepted' }; };
  let fail = false;
  const fakePage = { goto: async () => {}, close: async () => { closed++; } };
  crawler.launchBrowser = async () => ({ page: fakePage, context: { newPage: async () => fakePage }, browser: {} });
  crawler.closeBrowser = async () => {};
  crawler.crawlPostPage = async (_, url) => {
    fetches++;
    return { title: name, pageUrl: url, rawContent: `<article><p>${quote}</p><p>${description}</p><p><a href="${href}">Official website</a></p></article>` };
  };
  require('../signalExtractor').signalEndpoint = () => ({ model: 'fixture' });
  const realExtractor = require('../business/extractor');
  realExtractor.requestExtraction = async () => {
    calls++;
    if (fail) throw new Error('fixture error');
    return { projects: [{ name, quote, website_url: href, facts: [{ field: 'pricing', value: '$19', quote }, { field: 'description', value: description, quote: description }] }] };
  };
  const app = require('../server');
  const server = app.listen(0, '127.0.0.1');
  let browser;
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = (path, method = 'GET', body, local = true, signal) => fetch(base + path, { method, signal,
      headers: { 'Content-Type': 'application/json', ...(local ? { 'X-Business-Action': 'local' } : {}) }, body: JSON.stringify(body) });
    const json = async (...args) => {
      const response = await request(...args);
      const content = await response.json();
      assert.ok(response.ok, JSON.stringify(content));
      return content;
    };
    const recrawl = '/api/business/recrawl';
    const first = (await json('/api/sources','POST',{ name: 'Fixture', url: `${base}/list`, observationDelayHours: 0 })).source;
    assert.equal(first.analysis_type, 'demand');
    assert.equal((await request(`/api/crawl-profiles/${first.id}`, 'PUT', {analysis_type:'invalid'})).status, 400);
    await json(`/api/crawl-profiles/${first.id}`, 'PUT', {analysis_type:'business'});
    const article = `${base}/article`;
    const payload = { sourceId: first.id, url: article };
    assert.equal((await request(recrawl, 'POST', payload, false)).status, 403);
    assert.equal((await request(recrawl, 'POST', { ...payload, url:'https://elsewhere.test/' })).status, 400);
    async function readRun(path, body, decision, controller) {
      const response = await request(path, 'POST', body, true, controller?.signal);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /text\/event-stream/);
      const events = [];
      let buffer = '';
      try {
        for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
          buffer += part;
          let next;
          while ((next = buffer.indexOf('\n\n')) >= 0) {
            const line = buffer.slice(0, next);
            buffer = buffer.slice(next + 2);
            const event = JSON.parse(line.slice(6));
            events.push(event);
            if (event.type === 'paused_preflight') {
              if (!decision) controller.abort();
              else await json(`/api/preflight/${event.taskId}/${decision}`, 'POST', {});
            }
          }
        }
      } catch (err) { if (!controller?.signal.aborted) throw err; }
      return events;
    }
    const add = (url) => db.addObservedUrls(first.id, [url], db.getSourcePrimaryPage(first.id).id);
    add(article);
    const analyze = `/api/crawl/profile/${first.id}/analyze`;
    assert.ok((await readRun(analyze, {}, 'continue')).some(e => e.type === 'paused_preflight'));
    assert.equal(calls, 1);
    assert.equal(fetches, 1);
    assert.equal(db.getPostByUrl(article), undefined);
    assert.equal((await json('/api/sources'))[0].due_observed_url_count, 0);
    await readRun(analyze, {}, 'continue');
    assert.equal(calls, 1);
    const canceled = await readRun(recrawl, payload, 'cancel');
    assert.ok(canceled.some(e => e.type === 'done' && e.status === 'canceled'));
    await readRun(recrawl, payload, null, new AbortController());
    for (let i=0; i<50 && (await json('/api/crawl/completion')).running; i++) await new Promise(resolve => setTimeout(resolve,20));
    assert.equal((await json('/api/crawl/completion')).running, false);
    assert.equal(calls, 1);
    assert.equal((await readRun(recrawl, payload, 'continue')).at(-1).status, 'completed');
    assert.equal(closed, 3);
    const [record] = await json(`/api/business/extractions?sourceId=${first.id}&url=${encodeURIComponent(article)}`);
    assert.equal(record.kind, 'recrawl');
    const result = await json(`/api/business/extractions/${record.id}/reextract`, 'POST', {});
    assert.equal(result.status, 'completed');
    assert.equal((await json(`/api/business/extractions/${result.id}`)).parent_id, record.id);
    assert.equal(fetches, 2);
    const broken = `${base}/fail`;
    add(broken); fail = true;
    await readRun(analyze, {}, 'continue');
    add(`${base}/other`);
    const before = calls;
    await readRun(analyze, {}, 'continue');
    assert.equal(calls, before + 1);
    assert.equal((await json(`/api/business/extractions?url=${encodeURIComponent(broken)}`))[0].status, 'failed');
    assert.equal(db.getPostByUrl(broken), undefined);
    const projects = await json('/api/business/projects');
    assert.equal(projects.length, 1);
    const detail = await json(`/api/business/projects/${projects[0].id}`);
    assert.ok(detail.mentions[0].evidence.some(e => e.value === '$19' && e.quote === quote));
    const mention = detail.mentions[0];
    const subjectPath = `/api/business/mentions/${mention.id}/subject`;
    await json(subjectPath, 'PATCH', { state: 'suspected' });
    assert.equal((await json('/api/business/projects?subject=suspected'))[0].suspected_mention_count, 1);
    await json(subjectPath, 'PATCH', { state: 'auto' });
    assert.deepEqual(await json('/api/business/projects?subject=suspected'), []);
    for (const ev of detail.mentions.flatMap(m => m.evidence).filter(e => e.field === 'description' || e.field === 'pricing')) {
      await json(`/api/business/evidence/${ev.id}`, 'PATCH', { wrong: true });
    }
    const [fallback] = await json('/api/business/projects');
    assert.equal(fallback.summary_field, 'identity');
    assert.equal(fallback.summary, quote);
    assert.deepEqual(fallback.evidence_fields, []);
    for (const ev of detail.mentions.flatMap(m => m.evidence).filter(e => e.field === 'description' || e.field === 'pricing')) {
      await json(`/api/business/evidence/${ev.id}`, 'PATCH', { wrong: false });
    }
    const identities = detail.mentions.flatMap(m => m.evidence).filter(e => e.field === 'identity' || e.field === 'description');
    for (const ev of identities) await json(`/api/business/evidence/${ev.id}`, 'PATCH', { wrong: true });
    const [titleFallback] = await json('/api/business/projects');
    assert.equal(titleFallback.summary_field, 'title');
    assert.equal(titleFallback.summary, name);
    for (const ev of identities) await json(`/api/business/evidence/${ev.id}`, 'PATCH', { wrong: false });
    const store = db.getBusinessStore();
    const seed = (suffix, names) => {
      const attempt = store.claim({ source: first, url: `${base}/${suffix}`, kind: 'auto', model: 'fixture' });
      store.complete(attempt, names.map((name, i) => ({ name, nameKey: `fixture-${i}`, evidence: [] })));
    };
    seed('duplicate-ui', [name]);
    const [duplicate] = (await json(`/api/business/projects?q=${name}`)).filter(item => item.id !== projects[0].id);
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    const callsBeforeUI = calls;
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(`${base}/#manage`);
    await page.getByRole('button', { name: '展开', exact: true }).click();
    assert.equal(await page.getByRole('combobox', { name: '分析类型' }).inputValue(), 'business');
    await Promise.all([
      page.waitForResponse(resp => resp.url().includes('/api/crawl-sites/tree') && resp.ok()),
      page.getByRole('combobox', { name: '分析类型' }).selectOption('mixed'),
    ]);
    assert.equal(db.getSourceById(first.id).analysis_type, 'mixed');
    const detailLoads = [];
    page.on('request', req => {
      if (req.method() === 'GET' && /\/api\/business\/projects\/\d+$/.test(req.url())) detailLoads.push(req.url());
    });
    await page.getByRole('tab', { name: '商业情报' }).click();
    const listPanel = page.locator('#panel-business');
    const detailPanel = page.locator('#panel-business-detail');
    const search = listPanel.getByRole('textbox', { name: '搜索商业项目' });
    await search.fill(name);
    await listPanel.getByRole('button', { name: '筛选', exact: true }).click();
    const title = `#${projects[0].id} ${name}`;
    const detailPath = `/business/projects/${projects[0].id}`;
    const tabs = listPanel.getByRole('tablist', { name: '商业项目审核状态' });
    const tab = label => tabs.getByRole('tab', { name: label, exact: true });
    const project = listPanel.getByRole('button', { name: title, exact: true });
    const other = listPanel.getByRole('button', { name: `#${duplicate.id} ${name}`, exact: true });
    const group = listPanel.locator(`[data-project-id="${projects[0].id}"]`);
    const inline = group.locator('.business-inline-detail');
    const reviewNotice = listPanel.locator('#businessReviewNotice');
    const undo = reviewNotice.getByRole('button', { name: '撤销', exact: true });
    const patchResponse = () => page.waitForResponse(resp => resp.url().endsWith(`/api${detailPath}`) && resp.request().method() === 'PATCH');
    assert.equal(await tabs.getByRole('tab').count(), 3);
    assert.equal(await tab('未审核').getAttribute('aria-selected'), 'true');
    assert.equal(await listPanel.getByRole('combobox', { name: '审核状态' }).count(), 0);
    assert.equal(await project.getAttribute('lang'), 'en');
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    const summary = group.getByText(description, { exact: true });
    assert.equal(await summary.getAttribute('lang'), 'en');
    const sourceLink = group.getByRole('link', { name, exact: true });
    assert.equal(await sourceLink.getAttribute('lang'), 'en');
    await group.getByText('定价：有 · 收入：— · 用户数：—', { exact: true }).waitFor();
    assert.equal(projects[0].summary_field, 'description');
    assert.equal(projects[0].source_site, '127.0.0.1');
    assert.equal(projects[0].website_host, 'letterdesk.example');
    assert.equal(await detailPanel.isVisible(), false);
    const [sourceTab] = await Promise.all([page.waitForEvent('popup'), sourceLink.click()]);
    await sourceTab.close();
    await summary.evaluate(node => {
      const selection = window.getSelection();
      selection.selectAllChildren(node);
      node.click();
      selection.removeAllRanges();
    });
    assert.equal(await project.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(detailLoads, []);
    await summary.click();
    await inline.getByText('定价：$19', { exact: true }).first().waitFor();
    assert.equal(await project.getAttribute('aria-expanded'), 'true');
    assert.equal(await inline.locator('blockquote').first().getAttribute('lang'), 'en');
    assert.equal(await inline.getByRole('combobox', { name: '审核状态' }).count(), 0);
    const notes = inline.getByRole('textbox', { name: '中国市场备注' });
    await notes.click();
    await notes.fill('仅人工填写的测试备注');
    const [saved] = await Promise.all([patchResponse(), inline.getByRole('button', { name: '保存项目' }).click()]);
    assert.deepEqual(saved.request().postDataJSON(), { name, china_notes: '仅人工填写的测试备注' });
    await notes.waitFor();
    assert.equal(await notes.inputValue(), '仅人工填写的测试备注');
    assert.equal(await (await json(`/api${detailPath}`)).status, 'unread');
    await inline.getByRole('button', { name: /提取记录 #/ }).first().click();
    const snapshotDialog = page.locator('#businessSnapshotDialog');
    await snapshotDialog.locator('pre').waitFor();
    await snapshotDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await other.click();
    await inline.waitFor({ state: 'hidden' });
    assert.equal(await other.getAttribute('aria-expanded'), 'true');
    assert.equal(await listPanel.locator('.business-inline-detail:visible').count(), 1);
    const loads = detailLoads.filter(url => url.endsWith(detailPath)).length;
    await project.click();
    await inline.getByText('定价：$19', { exact: true }).first().waitFor();
    assert.equal(detailLoads.filter(url => url.endsWith(detailPath)).length, loads);
    await project.click();
    await inline.waitFor({ state: 'hidden' });
    await project.click();
    await inline.getByText('定价：$19', { exact: true }).first().waitFor();
    assert.equal(page.url(), `${base}/#business`);

    // Delay a rejected write to verify the optimistic removal and rollback of row + detail.
    let releasePatch;
    const gate = new Promise(resolve => { releasePatch = resolve; });
    const rejectPatch = async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await gate;
      await route.fulfill({ status: 500, json: { error: '审核写入失败（测试）' } });
    };
    await page.route(`**/api${detailPath}`, rejectPatch);
    await group.getByRole('button', { name: '忽略', exact: true }).click();
    try { await group.waitFor({ state: 'hidden' }); } finally { releasePatch(); }
    await listPanel.getByRole('alert').getByText(/审核写入失败/).waitFor();
    await inline.getByText('定价：$19', { exact: true }).first().waitFor();
    await page.unroute(`**/api${detailPath}`, rejectPatch);

    await group.getByRole('button', { name: '收藏', exact: true }).click();
    await project.waitFor({ state: 'hidden' });
    await inline.waitFor({ state: 'hidden' });
    await undo.waitFor();
    await tab('收藏').click();
    await project.waitFor();
    assert.equal(await tab('收藏').getAttribute('aria-selected'), 'true');
    assert.equal(await search.inputValue(), name);
    await undo.click();
    await project.waitFor({ state: 'hidden' });
    await reviewNotice.getByText(/恢复为未审核/).waitFor();
    await tab('未审核').click();
    await project.waitFor();
    await group.getByRole('button', { name: '忽略', exact: true }).click();
    await project.waitFor({ state: 'hidden' });
    await undo.waitFor();
    await tab('忽略').click();
    await project.waitFor();
    const [restored] = await Promise.all([patchResponse(), undo.click()]);
    assert.equal((await restored.json()).status, 'unread');
    await project.waitFor({ state: 'hidden' });
    await tab('未审核').click();
    await group.getByRole('button', { name: '忽略', exact: true }).click();
    await undo.waitFor();
    await tab('忽略').click();
    await group.getByRole('button', { name: '移回未审核', exact: true }).click();
    await project.waitFor({ state: 'hidden' });
    await reviewNotice.getByText(/已移回未审核/).waitFor();
    await tab('未审核').click();
    await project.waitFor();
    await listPanel.getByRole('button', { name: '疑似重复', exact: true }).click();
    await listPanel.getByRole('button', { name: '合并左侧到右侧', exact: true }).waitFor();
    await listPanel.getByRole('button', { name: `${title} · letterdesk.example`, exact: true }).click();
    await listPanel.locator('.business-inline-detail:visible').getByText('定价：$19', { exact: true }).first().waitFor();
    assert.equal(page.url(), `${base}/#business`);
    await listPanel.getByRole('button', { name: '返回项目列表', exact: true }).click();
    await project.waitFor();

    seed('page-ui', Array.from({ length: 51 }, (_, i) => `PageFixture ${i}`));
    await search.fill('PageFixture');
    await search.press('Enter');
    const pagination = listPanel.getByRole('navigation', { name: '商业项目分页' });
    const firstPageRows = listPanel.locator('[data-project-id]:visible');
    const [backfill] = await json('/api/business/projects?q=PageFixture&status=unread&page=2');
    const backfillRow = listPanel.locator(`[data-project-id="${backfill.id}"]`);
    await firstPageRows.first().getByRole('button', { name: '忽略', exact: true }).click();
    await backfillRow.waitFor();
    assert.equal(await firstPageRows.count(), 50);
    await reviewNotice.getByRole('button', { name: '撤销', exact: true }).last().click();
    await reviewNotice.getByText(/PageFixture.*恢复为未审核/).waitFor();
    await pagination.getByRole('button', { name: '下一页' }).click();
    await pagination.getByText('第 2 页', { exact: true }).waitFor();
    await firstPageRows.first().getByRole('button', { name: '忽略', exact: true }).click();
    await pagination.getByText('第 1 页', { exact: true }).waitFor();
    assert.equal(await firstPageRows.count(), 50);

    await page.goto(`${base}${detailPath}`);
    await detailPanel.getByText('定价：$19', { exact: true }).first().waitFor();
    assert.equal(await detailPanel.getByRole('combobox', { name: '审核状态' }).count(), 0);
    assert.equal(await listPanel.isVisible(), false);
    await page.goto(`${base}/business/projects/999999`);
    await detailPanel.getByText('项目详情加载失败：', { exact: false }).waitFor();
    assert.equal(await listPanel.isVisible(), false);
    assert.deepEqual(errors, []);
    assert.equal(calls, callsBeforeUI);
    fail = false;
    const mixedUrl = `${base}/mixed`;
    db.updateSourceMaxPages(first.id, 1);
    add(mixedUrl);
    const previousFetches = fetches;
    await readRun(analyze, {}, 'continue');
    assert.deepEqual(demandCalls, [mixedUrl]);
    assert.equal(fetches, previousFetches + 1);
    assert.equal(db.getPostByUrl(mixedUrl).analysis_status, 'pending');
    assert.equal((await json(`/api/business/extractions?url=${encodeURIComponent(mixedUrl)}`))[0].status, 'completed');
    await json(`/api/crawl-profiles/${first.id}`, 'PUT', {analysis_type:'demand'});
    const demandUrl = `${base}/demand`;
    add(demandUrl);
    const businessCalls = calls;
    await readRun(analyze, {}, 'continue');
    assert.equal(demandCalls.at(-1), demandUrl);
    assert.equal(calls, businessCalls);
    assert.deepEqual(await json(`/api/business/extractions?url=${encodeURIComponent(demandUrl)}`), []);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

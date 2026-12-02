const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { chromium } = require('playwright');

const powerHeader = { 'X-Crawl-Power': 'local' };

test('采集管理批量设置、完成后动作与组合工作流', { timeout: 90_000 }, async () => {
  process.env.DB_PATH = ':memory:';
  const db = require('../db');
  // The partial-failure scenario exits before any AI call.
  require('../signalExtractor').signalEndpoint = () => ({});
  const app = require('../server');
  const crawler = require('../crawler');
  const executed = [];
  app.locals.executePowerAction = async (action) => { executed.push(action); };
  const server = app.listen(0, '127.0.0.1');
  let browser;
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const site = db.createCrawlSite({ name: '页面回归网站', base_url: base });
    const first = db.createProfile(site.id, {
      name: '第一组', url: `${base}/#one`, discoverPageLimit: 1, analyzeLimit: 2, observationDelayHours: 24,
    });
    const second = db.createProfile(site.id, {
      name: '第二组', url: `${base}/#two`, discoverPageLimit: 2, analyzeLimit: 4, observationDelayHours: 36,
    });
    const url = '/api/crawl-profiles/crawl-settings/batch';
    const request = async (route, method = 'GET', body, headers = {}) => fetch(base + route, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    const batch = (body) => request(url, 'POST', body);
    assert.equal((await batch({ ids: [first.id, 99999], analyzeLimit: 100 })).status, 404);
    assert.equal((await batch({ ids: [first.id, second.id], discoverPageLimit: -1 })).status, 400);
    assert.equal((await batch({ ids: [first.id], analyzeLimit: '' })).status, 400);
    assert.throws(() => db.updateBatchSourceCrawlSettings([
      { id: first.id, analyzeLimit: 100, observationDelayHours: 0, discoverPageLimit: 100 },
      { id: 99999, analyzeLimit: 100, observationDelayHours: 0, discoverPageLimit: 100 },
    ]), /已撤销/);
    assert.equal(db.getSourceById(first.id).max_pages, 2);
    assert.equal((await request('/api/crawl/completion', 'PUT', { action: 'sleep' })).status, 403);

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.addInitScript(() => {
      window.testNotificationPermission = 'denied';
      window.testNotifications = [];
      Object.defineProperty(Notification, 'permission', { get: () => window.testNotificationPermission });
      ServiceWorkerRegistration.prototype.showNotification = async (title, options) => {
        window.testNotifications.push({ title, options });
      };
    });
    await page.goto(`${base}/#manage`);
    await page.locator('#crawlNotificationStatus').filter({ hasText: '浏览器通知权限被拒绝。' }).waitFor();
    await page.getByRole('button', { name: '展开', exact: true }).click();
    const selected = page.locator('[data-batch-profile]:checked');
    const firstBox = page.getByRole('checkbox', { name: '选择规则组：第一组' });
    await firstBox.check();
    assert.equal(await selected.count(), 1);
    await page.getByRole('button', { name: '反选', exact: true }).click();
    assert.equal(await firstBox.isChecked(), false);
    assert.equal(await selected.count(), 1);
    await page.getByRole('button', { name: '清除选择', exact: true }).click();
    assert.equal(await selected.count(), 0);
    await page.getByRole('button', { name: '全选', exact: true }).click();
    assert.equal(await selected.count(), 2);
    await page.locator('#batchCrawlSettings [name=discoverPageLimit]').fill('7');
    await page.locator('#batchCrawlSettings [name=observationDelayHours]').fill('48.5');
    await page.getByRole('button', { name: '应用到选中项' }).click();
    await page.getByText('已更新 2 个规则组。', { exact: true }).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('.profile-row')].length === 2 &&
      [...document.querySelectorAll('.profile-row')].every((row) => /发现上限\s*7/.test(row.innerText) && /复查小时\s*48\.5/.test(row.innerText)));
    assert.equal(db.getSourceById(first.id).max_pages, 2);
    assert.equal(db.getSourceById(second.id).max_pages, 4);
    await page.locator('#batchCrawlSettings [name=analyzeLimit]').fill('6');
    await page.getByRole('button', { name: '应用到选中项' }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('.profile-row')].length === 2 &&
      [...document.querySelectorAll('.profile-row')].every((row) => /分析总上限\s*6/.test(row.innerText)));

    const select = page.locator('#crawlCompletionAction');
    await page.waitForFunction(() => !document.querySelector('#crawlCompletionAction').disabled);
    assert.equal(await select.inputValue(), 'none');
    const saveAction = async (action) => {
      const saved = page.waitForResponse((r) => r.url().endsWith('/api/crawl/completion') && r.request().method() === 'PUT' && r.ok());
      await select.selectOption(action);
      await saved;
      await page.waitForFunction(() => !document.querySelector('#crawlCompletionAction').disabled);
    };
    await saveAction('hibernate');
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#crawlCompletionAction').value === 'hibernate');
    await page.getByRole('button', { name: '展开', exact: true }).click();
    await page.getByRole('button', { name: '全选', exact: true }).click();

    // Isolate real Chrome discovery from the user's CDP profile and remote sites.
    crawler.launchBrowser = async () => {
      const context = await browser.newContext();
      return { browser: context, context, page: await context.newPage() };
    };
    crawler.closeBrowser = async (context) => context.close();
    const cycle = page.getByRole('button', { name: '执行一轮工作流' }).filter({ visible: true });
    await page.evaluate(() => { window.testNotificationPermission = 'granted'; });
    await cycle.click();
    const preflight = page.locator('#preflightPanel');
    await preflight.getByRole('button', { name: '确认继续' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '应用到选中项' }).isDisabled(), true);
    assert.equal((await batch({ ids: [first.id], discoverPageLimit: 0 })).status, 409);
    assert.equal((await request(`/api/sources/${first.id}/crawl-settings`, 'POST', { analyzeLimit: 10 })).status, 409);
    await saveAction('sleep');
    await preflight.getByRole('button', { name: '确认继续' }).click();
    await page.locator('#crawlPowerMessage').filter({ hasText: /本次结果：成功，失败 0 项。\d+ 秒后睡眠/ }).waitFor();
    await page.waitForFunction(() => window.testNotifications.length === 1);
    const [{ title, options }] = await page.evaluate(() => window.testNotifications);
    assert.equal(title, '一轮工作流：成功');
    assert.equal(options.requireInteraction, true);
    await page.locator('.crawl-summary-title').filter({ hasText: '黑名单拦截 0 条' }).waitFor();
    assert.match(options.body, /新增观察 \d+ 条，已分析 0 条，失败 0 项.*耗时 .*秒.*后睡眠/);
    assert.deepEqual(options.actions, [{ action: 'cancel', title: '取消电源动作' }]);
    await page.getByRole('button', { name: '取消电源动作' }).click();
    await page.getByText('已取消本次电源动作。', { exact: true }).waitFor();
    const readCompletion = async () => (await request('/api/crawl/completion')).json();
    const canceledPowerId = (await readCompletion()).power.id;
    assert.equal((await request(`/api/crawl/completion/${canceledPowerId}/cancel`, 'POST', undefined, powerHeader)).status, 409);

    await cycle.click();
    await preflight.getByRole('button', { name: '取消任务' }).click();
    await page.waitForFunction(() => document.querySelector('#stopCrawlBtn').disabled);
    assert.equal((await readCompletion()).power.id, canceledPowerId);
    await cycle.click();
    await preflight.getByRole('button', { name: '确认继续' }).waitFor();
    await page.getByRole('button', { name: '停止任务', exact: true }).click();
    for (let i = 0; i < 50 && (await readCompletion()).running; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await readCompletion()).running, false);
    assert.equal((await readCompletion()).power.id, canceledPowerId);

    // With due content, the second phase gets a separate preflight and attempts analysis.
    db.updateSourceCrawlSettings(first.id, 1, 0, 0);
    db.updateSourceCrawlSettings(second.id, 1, 0, 0);
    db.addObservedUrls(first.id, [`${base}/#due`], db.listEnabledPagesBySourceId(first.id)[0].id);
    crawler.crawlPostPage = async () => { throw new Error('fixture post failure'); };
    await cycle.click();
    await preflight.getByRole('button', { name: '确认继续' }).click();
    await preflight.getByRole('link', { name: `${base}/#due` }).waitFor();
    await preflight.getByRole('button', { name: '确认继续' }).click();
    const expectCountdown = async (status, result, failed) => {
      const title = `一轮工作流：${result}`;
      await page.waitForFunction((title) => window.testNotifications.some((item) => item.title === title), title);
      const { power } = await readCompletion();
      assert.equal(power.status, 'pending');
      assert.equal(power.result, status);
      assert.equal(power.failed, failed);
      await page.locator('#crawlPowerMessage').filter({ hasText: `本次结果：${result}，失败 ${failed} 项。` }).waitFor();
      const options = await page.evaluate((title) => window.testNotifications.find((item) => item.title === title).options, title);
      assert.match(options.body, new RegExp(`失败 ${failed} 项.*秒后睡眠`));
      assert.deepEqual(options.actions, [{ action: 'cancel', title: '取消电源动作' }]);
      assert.equal(options.data.powerId, power.id);
      return power.id;
    };
    const partialPowerId = await expectCountdown('partial', '部分失败', 2);
    const postBlock = page.locator('#crawlLog details.crawl-log-post').last();
    const blockSummary = postBlock.locator('summary');
    const errorRow = postBlock.locator('.log-line.error', { hasText: '文章页采集失败' });
    await errorRow.waitFor();
    await blockSummary.click();
    assert.equal(await errorRow.isVisible(), false);
    await blockSummary.click();
    await page.locator('#crawlLogLevel').selectOption('error');
    assert.equal(await errorRow.isVisible(), true);
    await page.locator('#crawlLogSearch').fill('无匹配日志关键字');
    assert.equal(await postBlock.isVisible(), false);
    await page.locator('#crawlLogSearch').fill('保留在观察池');
    assert.equal(await errorRow.isVisible(), true);
    await page.locator('#crawlLogSearch').clear();
    await page.locator('#crawlLogLevel').selectOption('');

    const launchBrowser = crawler.launchBrowser;
    crawler.launchBrowser = async () => { throw new Error('fixture browser failure'); };
    await cycle.click();
    const failedPowerId = await expectCountdown('failed', '失败', 1);
    assert.notEqual(failedPowerId, partialPowerId);
    assert.equal((await request(`/api/crawl/completion/${partialPowerId}/cancel`, 'POST', undefined, powerHeader)).status, 409);

    crawler.launchBrowser = launchBrowser;
    const controller = new AbortController();
    const stream = await fetch(`${base}/api/crawl/all/cycle`, { method: 'POST', headers: powerHeader, signal: controller.signal });
    const reader = stream.body.getReader();
    let events = '';
    while (!events.includes('paused_preflight')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      events += new TextDecoder().decode(value);
    }
    controller.abort();
    await page.waitForFunction(async (id) => {
      const { power, running } = await (await fetch('/api/crawl/completion')).json();
      return !running && power.id !== id && power.result === 'failed' && power.failed === 1
        && crawlCompletionState?.power?.id === power.id;
    }, failedPowerId);
    await page.getByRole('button', { name: '取消电源动作' }).click();
    await page.getByText('已取消本次电源动作。', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(executed, []);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

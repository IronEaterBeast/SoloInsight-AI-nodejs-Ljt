const fs = require('fs');
const path = require('path');
const express = require('express');

const config = require('./config');
const db = require('./db');
const { filterUrls, testUrlRules } = require('./urlFilter');
const { preprocess } = require('./cleaner');
const { analyzePost } = require('./ai');
const {
  encode,
  isModelLoaded,
  findSimilarDirection,
} = require('./vectorizer');
const crawler = require('./crawler');

const app = express();

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

db.initDb();

const runtimeLogDir = path.join(__dirname, 'runtime-logs-delete-periodically');

function appendRuntimeLog(message) {
  try {
    fs.mkdirSync(runtimeLogDir, { recursive: true });
    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    const timestamp = now.toISOString();
    const logPath = path.join(runtimeLogDir, `${date}.log`);
    fs.appendFileSync(logPath, `[${timestamp}] ${message}\n`, 'utf8');
  } catch (err) {
    console.error('[日志] 写入运行日志失败:', err);
  }
}

function sendSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendLog(res, message) {
  appendRuntimeLog(message);
  sendSse(res, { type: 'log', message });
}

function setupSse(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const DIRECTION_LABELS = new Set(['pending', 'focus', 'consider', 'later', 'rejected']);
const URL_RULE_TYPES = new Set(['include', 'exclude']);
const URL_MATCH_TYPES = new Set(['contains', 'starts_with', 'ends_with', 'regex']);
const CLEAN_RULE_TYPES = new Set(['css_selector', 'keyword']);

function badRequest(res, message) {
  return res.status(400).json({ error: message });
}

function requireString(value, fieldName, maxLength = 1000) {
  const text = String(value || '').trim();
  if (!text) {
    throw new Error(`${fieldName} is required`);
  }
  return text.slice(0, maxLength);
}

function normalizeHttpUrl(value) {
  const url = requireString(value, 'url', 2000);
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('url must start with http:// or https://');
  }
  return parsed.href;
}

function normalizeMaxPages(value, fallback = 3) {
  const number = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(number)) {
    throw new Error('maxPages must be a non-negative integer');
  }

  const maxPages = Math.floor(number);
  if (maxPages < 0) {
    throw new Error('maxPages must be a non-negative integer');
  }

  return maxPages;
}

async function launchBrowserSession() {
  const session = await crawler.launchBrowser(config.CHROME_DEBUG_URL);
  if (session?.page) {
    return session;
  }

  const browser = session?.browser || session;
  let page = session?.page;

  if (!page && browser?.contexts) {
    const contexts = browser.contexts();
    const context = contexts[0] || await browser.newContext();
    page = context.pages()[0] || await context.newPage();
  }

  return {
    browser,
    page,
  };
}

async function closeBrowserSession(session) {
  if (crawler.closeBrowser) {
    await crawler.closeBrowser(session.browser || session);
    return;
  }

  await session.browser?.close?.();
}

async function crawlListPage(page, sourceUrl) {
  return crawler.crawlListPage(page, sourceUrl);
}

async function crawlListPages(page, sourceUrl, maxPages, res) {
  if (crawler.crawlListPages) {
    return crawler.crawlListPages(page, sourceUrl, maxPages, (pageNumber, url) => {
      sendLog(res, `采集列表页 ${pageNumber}/${maxPages}：${url}`);
    });
  }

  return {
    urls: await crawlListPage(page, sourceUrl),
    crawledPages: 1,
  };
}

async function crawlPostPage(page, url) {
  const result = await crawler.crawlPostPage(page, url);

  if (typeof result === 'string') {
    return {
      title: '',
      rawContent: result,
    };
  }

  return {
    title: result?.title || '',
    rawContent: result?.rawContent || result?.html || result?.content || '',
  };
}

function getActiveSources() {
  return db.getSources().filter((source) => source.is_active !== 0);
}

async function processSource(source, page, res) {
  const stats = {
    sourceId: source.id,
    maxPages: Number(source.max_pages ?? 3),
    crawledPages: 0,
    links: 0,
    filtered: 0,
    newUrls: 0,
    processed: 0,
    valuable: 0,
    merged: 0,
    created: 0,
    skipped: 0,
  };

  const maxPages = Math.max(0, Number(source.max_pages ?? 3) || 0);
  stats.maxPages = maxPages;
  if (maxPages === 0) {
    sendLog(res, `采集源"${source.name}"采集页数为0，跳过`);
    db.updateSourceStats(source.id, 0);
    return stats;
  }

  const listResult = await crawlListPages(page, source.url, maxPages, res);
  const urls = listResult.urls;
  stats.crawledPages = listResult.crawledPages;
  const listUrls = Array.isArray(urls) ? urls : [];
  stats.links = listUrls.length;
  sendLog(res, `已采集${stats.crawledPages}个列表页，获取到${stats.links}个链接`);

  const filteredUrls = filterUrls(listUrls, source.id);
  stats.filtered = filteredUrls.length;
  sendLog(res, `规则过滤后${stats.filtered}个`);

  const newUrls = filteredUrls.filter((url) => !db.urlSeen(url));
  stats.newUrls = newUrls.length;
  sendLog(res, `新链接${stats.newUrls}个`);

  const rejectedSummary = db.getRejectedSummary();

  for (let i = 0; i < newUrls.length; i += 1) {
    const url = newUrls[i];
    sendLog(res, `[${i + 1}/${newUrls.length}] ${url}`);

    if (db.postExists(url)) {
      db.markUrlsSeen([url], source.id);
      stats.skipped += 1;
      sendLog(res, '已入库，跳过');
      continue;
    }

    const post = await crawlPostPage(page, url);
    if (!post.rawContent) {
      stats.skipped += 1;
      sendLog(res, '内容为空，跳过');
      continue;
    }

    const content = preprocess(post.rawContent, source.id, config.MAX_CONTENT_CHARS);
    if (!content) {
      stats.skipped += 1;
      sendLog(res, '清洗后内容为空，跳过');
      continue;
    }

    const analysis = await analyzePost(post.title, content, rejectedSummary);
    if (!analysis) {
      stats.skipped += 1;
      sendLog(res, 'AI分析失败');
      continue;
    }

    if (!analysis.is_valuable) {
      db.addPost(source.id, url, post.title, content, post.rawContent, null, 0);
      db.markUrlsSeen([url], source.id);
      stats.processed += 1;
      sendLog(res, '无价值跳过');
      continue;
    }

    const postRecord = db.addPost(source.id, url, post.title, content, post.rawContent, null, 1);
    const directions = Array.isArray(analysis.directions) ? analysis.directions : [analysis];

    for (const direction of directions) {
      if (!isModelLoaded()) {
        sendLog(res, '正在加载本地向量模型，首次加载可能需要较长时间...');
      }

      sendLog(res, `正在生成方向向量："${direction.title}"`);
      const newVector = await encode(direction.title);
      sendLog(res, '方向向量生成完成，开始相似方向匹配');

      const directionId = findSimilarDirection(
        newVector,
        db.getAllDirectionVectors(),
        config.SIMILARITY_THRESHOLD,
      );

      let finalDirectionId = directionId;
      if (directionId) {
        stats.merged += 1;
        sendLog(res, `合并至已有方向"${direction.title}"`);
      } else {
        finalDirectionId = db.addDirection(
          direction.title,
          direction.summary,
          direction.required_skills,
          direction.required_capital,
          direction.solo_score,
          direction.risk_points,
        );
        db.addVector(finalDirectionId, newVector);
        stats.created += 1;
        sendLog(res, `新方向"${direction.title}"`);
      }

      db.addPostDirection(postRecord.id, finalDirectionId);
    }

    db.markUrlsSeen([url], source.id);
    stats.processed += 1;
    stats.valuable += 1;
  }

  const hitRate = stats.processed > 0 ? stats.valuable / stats.processed : 0;
  db.updateSourceStats(source.id, hitRate);

  return stats;
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

app.get('/api/sources', (req, res) => {
  res.json(db.getSources());
});

app.post('/api/sources', (req, res) => {
  try {
    const name = requireString(req.body.name, 'name', 120);
    const url = normalizeHttpUrl(req.body.url);
    const maxPages = normalizeMaxPages(req.body.maxPages, 3);
    const existing = db.getSources().find((source) => source.url === url);
    const source = db.addSource(name, url, maxPages);
    res.json({
      ok: true,
      source,
      existed: Boolean(existing && existing.id === source.id),
      restored: Boolean(source.restored),
    });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/sources/:id/toggle', (req, res) => {
  db.toggleSource(req.params.id, req.body.isActive);
  res.json({ ok: true });
});

app.post('/api/sources/:id/max-pages', (req, res) => {
  let maxPages;
  try {
    maxPages = normalizeMaxPages(req.body.maxPages, 3);
  } catch (err) {
    return badRequest(res, err.message);
  }

  db.updateSourceMaxPages(req.params.id, maxPages);
  res.json({ ok: true });
});

app.delete('/api/sources/:id/collected-data', (req, res) => {
  if (req.body.confirm !== true) {
    return badRequest(res, 'confirm is required');
  }

  const source = db.getSourceById(req.params.id);
  if (!source) {
    return res.status(404).json({ error: 'source_not_found' });
  }

  const result = db.clearSourceCollectedData(source.id);
  res.json({ ok: true, result });
});

app.delete('/api/sources/:id', (req, res) => {
  const source = db.getSourceById(req.params.id);
  if (!source) {
    return res.status(404).json({ error: 'source_not_found' });
  }

  const result = db.deleteSource(source.id);
  res.json({ ok: true, result });
});

app.get('/api/sources/:id/collected-urls', (req, res) => {
  const source = db.getSourceById(req.params.id);
  if (!source) {
    return res.status(404).json({ error: 'source_not_found' });
  }

  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 20;
  res.json(db.getSourceCollectedUrls(source.id, page, pageSize));
});

app.get('/api/sources/:sid/url-rules', (req, res) => {
  res.json(db.getUrlRules(req.params.sid));
});

app.post('/api/sources/:sid/url-rules', (req, res) => {
  const { ruleType, matchType } = req.body;
  if (!URL_RULE_TYPES.has(ruleType)) {
    return badRequest(res, 'invalid ruleType');
  }
  if (!URL_MATCH_TYPES.has(matchType)) {
    return badRequest(res, 'invalid matchType');
  }

  let pattern;
  try {
    pattern = requireString(req.body.pattern, 'pattern', 2000);
    if (matchType === 'regex') {
      new RegExp(pattern);
    }
  } catch (err) {
    return badRequest(res, err.message);
  }

  const description = String(req.body.description || '').trim().slice(0, 500);
  const result = db.addUrlRule(req.params.sid, ruleType, matchType, pattern, description);
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.post('/api/url-rules/:id/toggle', (req, res) => {
  db.toggleUrlRule(req.params.id, req.body.isActive);
  res.json({ ok: true });
});

app.delete('/api/url-rules/:id', (req, res) => {
  db.deleteUrlRule(req.params.id);
  res.json({ ok: true });
});

app.post('/api/sources/:sid/url-rules/test', (req, res) => {
  const rules = db.getUrlRules(req.params.sid);
  const urls = Array.isArray(req.body.urls) ? req.body.urls.map((url) => String(url).trim()).filter(Boolean) : [];
  res.json(testUrlRules(urls, rules));
});

app.get('/api/sources/:sid/clean-rules', (req, res) => {
  res.json(db.getCleanRules(req.params.sid));
});

app.post('/api/sources/:sid/clean-rules', (req, res) => {
  const { ruleType } = req.body;
  if (!CLEAN_RULE_TYPES.has(ruleType)) {
    return badRequest(res, 'invalid ruleType');
  }

  let pattern;
  try {
    pattern = requireString(req.body.pattern, 'pattern', 2000);
  } catch (err) {
    return badRequest(res, err.message);
  }

  const description = String(req.body.description || '').trim().slice(0, 500);
  const result = db.addCleanRule(req.params.sid, ruleType, pattern, description);
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.post('/api/clean-rules/:id/toggle', (req, res) => {
  db.toggleCleanRule(req.params.id, req.body.isActive);
  res.json({ ok: true });
});

app.delete('/api/clean-rules/:id', (req, res) => {
  db.deleteCleanRule(req.params.id);
  res.json({ ok: true });
});

app.post('/api/crawl/source/:sourceId', asyncHandler(async (req, res) => {
  setupSse(res);

  let session = null;
  try {
    const source = db.getSourceById(req.params.sourceId);
    if (!source) {
      sendSse(res, { type: 'done', stats: { error: 'source_not_found' } });
      res.end();
      return;
    }

    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');

    const stats = await processSource(source, session.page, res);
    await closeBrowserSession(session);
    session = null;

    appendRuntimeLog(`采集完成：${JSON.stringify(stats)}`);
    sendSse(res, { type: 'done', stats });
    res.end();
  } catch (err) {
    console.error('[采集] 失败:', err);
    sendLog(res, `采集失败：${err.message}`);
    appendRuntimeLog(`采集完成：${JSON.stringify({ error: err.message })}`);
    sendSse(res, { type: 'done', stats: { error: err.message } });
    res.end();
  } finally {
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/crawl/all', asyncHandler(async (req, res) => {
  setupSse(res);

  let session = null;
  const allStats = [];

  try {
    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');

    const sources = getActiveSources();
    for (const source of sources) {
      sendLog(res, `开始采集：${source.name}`);
      const stats = await processSource(source, session.page, res);
      allStats.push(stats);
    }

    await closeBrowserSession(session);
    session = null;

    appendRuntimeLog(`采集完成：${JSON.stringify({ sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { sources: allStats } });
    res.end();
  } catch (err) {
    console.error('[采集] 失败:', err);
    sendLog(res, `采集失败：${err.message}`);
    appendRuntimeLog(`采集完成：${JSON.stringify({ error: err.message, sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { error: err.message, sources: allStats } });
    res.end();
  } finally {
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.get('/api/directions/all/page', (req, res) => {
  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 20;
  res.json(db.getAllDirectionsPaged(page, pageSize));
});

app.get('/api/directions/:label/page', (req, res) => {
  if (!DIRECTION_LABELS.has(req.params.label)) {
    return badRequest(res, 'invalid label');
  }

  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 20;
  res.json(db.getDirectionsByLabelPaged(req.params.label, page, pageSize));
});

app.get('/api/directions/:id/posts', (req, res) => {
  const directionId = Number(req.params.id);
  if (!Number.isInteger(directionId) || directionId <= 0) {
    return badRequest(res, 'invalid direction id');
  }

  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 20;
  res.json(db.getDirectionPosts(directionId, page, pageSize));
});

app.get('/api/directions/:label', (req, res) => {
  res.json(db.getDirectionsByLabel(req.params.label));
});

app.post('/api/directions/:id/label', (req, res) => {
  if (!DIRECTION_LABELS.has(req.body.label)) {
    return badRequest(res, 'invalid label');
  }

  db.updateDirectionLabel(req.params.id, req.body.label);
  res.json({ ok: true });
});

app.get('/api/stats', (req, res) => {
  res.json(db.getStats());
});

app.use((err, req, res, next) => {
  console.error('[服务] 请求失败:', err);
  res.status(500).json({ error: err.message });
});

app.listen(config.PORT, () => {
  console.log(`Opportunity Radar running at http://localhost:${config.PORT}`);
});

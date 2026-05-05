const path = require('path');
const express = require('express');

const config = require('./config');
const db = require('./db');
const { filterUrls, testUrlRules } = require('./urlFilter');
const { preprocess } = require('./cleaner');
const { analyzePost } = require('./ai');
const {
  encode,
  findSimilarDirection,
} = require('./vectorizer');
const crawler = require('./crawler');

const app = express();

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

db.initDb();

function sendSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendLog(res, message) {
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
    links: 0,
    filtered: 0,
    newUrls: 0,
    processed: 0,
    valuable: 0,
    merged: 0,
    created: 0,
    skipped: 0,
  };

  const urls = await crawlListPage(page, source.url);
  const listUrls = Array.isArray(urls) ? urls : [];
  stats.links = listUrls.length;
  sendLog(res, `获取到${stats.links}个链接`);

  const filteredUrls = filterUrls(listUrls, source.id);
  stats.filtered = filteredUrls.length;
  sendLog(res, `规则过滤后${stats.filtered}个`);

  const newUrls = filteredUrls.filter((url) => !db.urlSeen(url));
  stats.newUrls = newUrls.length;
  db.markUrlsSeen(newUrls, source.id);
  sendLog(res, `新链接${stats.newUrls}个`);

  const rejectedSummary = db.getRejectedSummary();

  for (let i = 0; i < newUrls.length; i += 1) {
    const url = newUrls[i];
    sendLog(res, `[${i + 1}/${newUrls.length}] ${url}`);

    if (db.postExists(url)) {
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
      stats.processed += 1;
      sendLog(res, '无价值跳过');
      continue;
    }

    const newVector = await encode(analysis.title);
    const directionId = findSimilarDirection(
      newVector,
      db.getAllDirectionVectors(),
      config.SIMILARITY_THRESHOLD,
    );

    let finalDirectionId = directionId;
    if (directionId) {
      db.incrementDirectionPostCount(directionId);
      stats.merged += 1;
      sendLog(res, `合并至已有方向"${analysis.title}"`);
    } else {
      finalDirectionId = db.addDirection(
        analysis.title,
        analysis.summary,
        analysis.required_skills,
        analysis.required_capital,
        analysis.solo_score,
        analysis.risk_points,
      );
      db.addVector(finalDirectionId, newVector);
      stats.created += 1;
      sendLog(res, `新方向"${analysis.title}"`);
    }

    db.addPost(source.id, url, post.title, content, post.rawContent, finalDirectionId, 1);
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
  const { name, url } = req.body;
  const existing = db.getSources().find((source) => source.url === url);
  const source = db.addSource(name, url);
  res.json({
    ok: true,
    source,
    existed: Boolean(existing),
  });
});

app.post('/api/sources/:id/toggle', (req, res) => {
  db.toggleSource(req.params.id, req.body.isActive);
  res.json({ ok: true });
});

app.get('/api/sources/:sid/url-rules', (req, res) => {
  res.json(db.getUrlRules(req.params.sid));
});

app.post('/api/sources/:sid/url-rules', (req, res) => {
  const { ruleType, matchType, pattern, description } = req.body;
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
  res.json(testUrlRules(req.body.urls || [], rules));
});

app.get('/api/sources/:sid/clean-rules', (req, res) => {
  res.json(db.getCleanRules(req.params.sid));
});

app.post('/api/sources/:sid/clean-rules', (req, res) => {
  const { ruleType, pattern, description } = req.body;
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
    const source = db.getSources().find((item) => Number(item.id) === Number(req.params.sourceId));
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

    sendSse(res, { type: 'done', stats });
    res.end();
  } catch (err) {
    console.error('[采集] 失败:', err);
    sendLog(res, `采集失败：${err.message}`);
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

    sendSse(res, { type: 'done', stats: { sources: allStats } });
    res.end();
  } catch (err) {
    console.error('[采集] 失败:', err);
    sendLog(res, `采集失败：${err.message}`);
    sendSse(res, { type: 'done', stats: { error: err.message, sources: allStats } });
    res.end();
  } finally {
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.get('/api/directions/:label', (req, res) => {
  res.json(db.getDirectionsByLabel(req.params.label));
});

app.post('/api/directions/:id/label', (req, res) => {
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

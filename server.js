const fs = require('fs');
const path = require('path');
const express = require('express');

const config = require('./config');
const db = require('./db');
const { filterUrls, testUrlRules } = require('./urlFilter');
const { rewriteUrls, testUrlReplaceRules } = require('./urlRewriter');
const { parseRegexPattern } = require('./regexPattern');
const { debugCleanHtml, preprocess } = require('./cleaner');
const {
  analyzePost,
  getSafeAiEndpointConfigs,
  testAiEndpoint,
} = require('./ai');
const {
  encode,
  findSimilarDirection,
  isModelLoaded,
} = require('./vectorizer');
const {
  calculateOpportunityScore,
  hardRejectOpportunity,
} = require('./opportunityRules');
const crawler = require('./crawler');

const app = express();

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

db.initDb();

const runtimeLogDir = path.join(__dirname, 'runtime-logs-delete-periodically');
const preflightTasks = new Map();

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
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendLog(res, message) {
  appendRuntimeLog(message);
  sendSse(res, { type: 'log', message });
}

class TaskCanceledError extends Error {
  constructor(message = '任务已取消') {
    super(message);
    this.name = 'TaskCanceledError';
  }
}

class AiRequestTimeoutError extends Error {
  constructor(message = 'AI分析超时') {
    super(message);
    this.name = 'AiRequestTimeoutError';
    this.code = 'AI_TIMEOUT';
  }
}

function sendAiContentLog(res, payload) {
  const content = String(payload.content || '');
  appendRuntimeLog(`发送给AI的清洗内容：${payload.title || '无标题'} ${payload.url || ''}\n${content}`);
  sendSse(res, {
    type: 'ai_content',
    title: payload.title || '',
    url: payload.url || '',
    length: content.length,
    content,
  });
}

function buildOpportunityVectorText(opportunity) {
  return [
    opportunity.title,
    opportunity.summary,
    opportunity.opportunity_type,
    opportunity.target_user,
    opportunity.pain_point,
    opportunity.solution,
    opportunity.why_now,
    opportunity.business_model,
    opportunity.manual_notes ? String(opportunity.manual_notes).slice(0, 3000) : '',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
}

function setupSse(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const task = {
    canceled: false,
    abortController: new AbortController(),
    cancelHandlers: new Set(),
    throwIfCanceled() {
      if (this.canceled) throw new TaskCanceledError();
    },
    onCancel(handler) {
      this.cancelHandlers.add(handler);
      return () => this.cancelHandlers.delete(handler);
    },
  };

  req.on('close', () => {
    if (res.writableEnded) return;
    task.canceled = true;
    task.abortController.abort();
    appendRuntimeLog('SSE连接已关闭，取消后端采集任务');
    for (const handler of task.cancelHandlers) {
      Promise.resolve()
        .then(handler)
        .catch((err) => console.error('[任务取消] 清理失败:', err));
    }
  });

  return task;
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const SOURCE_TYPES = new Set(['auto', 'forum', 'job', 'product', 'reddit', 'trend', 'unknown']);
const OPPORTUNITY_ORIGIN_TYPES = new Set(['system', 'manual']);
const OPPORTUNITY_LABELS = new Set(['pending', 'focus', 'consider', 'later', 'ai_rejected', 'rejected']);
const URL_RULE_TYPES = new Set(['include', 'exclude']);
const CLEAN_RULE_TYPES = new Set(['content_root', 'css_selector', 'keyword']);
const MARKET_STAGES = new Set(['early', 'growing', 'crowded', 'unknown']);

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

function normalizeDiscoverPageLimit(value, fallback = 1) {
  const number = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(number)) {
    throw new Error('discoverPageLimit must be a non-negative integer');
  }

  const pageLimit = Math.floor(number);
  if (pageLimit < 0) {
    throw new Error('discoverPageLimit must be a non-negative integer');
  }

  return pageLimit;
}

function normalizeObservationDelayHours(value, fallback = 24) {
  const number = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(number)) {
    throw new Error('observationDelayHours must be a non-negative number');
  }

  if (number < 0) {
    throw new Error('observationDelayHours must be a non-negative number');
  }

  return number;
}

function normalizeSourceType(value) {
  const sourceType = String(value || 'auto').trim().toLowerCase();
  if (!SOURCE_TYPES.has(sourceType)) {
    throw new Error('invalid sourceType');
  }
  return sourceType;
}

function normalizeOpportunityOriginType(value, fallback = 'system') {
  const originType = String(value || fallback).trim().toLowerCase();
  if (!OPPORTUNITY_ORIGIN_TYPES.has(originType)) {
    throw new Error('invalid originType');
  }
  return originType;
}

function normalizeMarketStage(value, fallback = 'unknown') {
  const stage = String(value || fallback).trim().toLowerCase();
  return MARKET_STAGES.has(stage) ? stage : fallback;
}

function normalizeScoreField(value, fieldName, fallback = 5) {
  const number = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 10) {
    throw new Error(`${fieldName} must be a number between 0 and 10`);
  }
  return Math.round(number * 10) / 10;
}

function normalizeOptionalText(value, maxLength = 5000) {
  return String(value || '').trim().slice(0, maxLength);
}

function parseTextList(value, maxItems = 20, maxLength = 200) {
  return String(value || '')
    .split(/\r?\n|,|，|;|；/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxLength));
}

function buildManualOpportunityPayload(body = {}) {
  const opportunity = {
    title: requireString(body.title, 'title', 200),
    origin_type: normalizeOpportunityOriginType('manual'),
    source_type: normalizeSourceType(body.sourceType || body.source_type || 'unknown'),
    opportunity_type: normalizeOptionalText(body.opportunityType || body.opportunity_type || '其他', 100) || '其他',
    target_user: normalizeOptionalText(body.targetUser || body.target_user, 1000),
    pain_point: normalizeOptionalText(body.painPoint || body.pain_point, 4000),
    solution: normalizeOptionalText(body.solution, 4000),
    why_now: normalizeOptionalText(body.whyNow || body.why_now, 3000),
    evidence: normalizeOptionalText(body.evidence, 4000),
    business_model: normalizeOptionalText(body.businessModel || body.business_model, 1000),
    traffic_channel: normalizeOptionalText(body.trafficChannel || body.traffic_channel, 1000),
    required_skills: parseTextList(body.requiredSkills || body.required_skills, 20, 100),
    required_capital: normalizeOptionalText(body.requiredCapital || body.required_capital, 500),
    market_stage: normalizeMarketStage(body.marketStage || body.market_stage || 'unknown'),
    china_advantage: normalizeOptionalText(body.chinaAdvantage || body.china_advantage, 2000),
    // 评分字段允许显式传 0，因此这里必须用 ?? 保留数字 0。
    solo_score: normalizeScoreField(body.soloScore ?? body.solo_score, 'soloScore'),
    sales_dependency: normalizeScoreField(body.salesDependency ?? body.sales_dependency, 'salesDependency'),
    automation_potential: normalizeScoreField(body.automationPotential ?? body.automation_potential, 'automationPotential'),
    asset_potential: normalizeScoreField(body.assetPotential ?? body.asset_potential, 'assetPotential'),
    competition_risk: normalizeScoreField(body.competitionRisk ?? body.competition_risk, 'competitionRisk'),
    speed_to_money: normalizeScoreField(body.speedToMoney ?? body.speed_to_money, 'speedToMoney'),
    risk_points: normalizeOptionalText(body.riskPoints || body.risk_points, 4000),
    next_validation_steps: parseTextList(body.nextValidationSteps || body.next_validation_steps, 20, 300),
    // manual_notes 专门留给用户做长备注，不挤占 AI 结构化字段。
    manual_notes: normalizeOptionalText(body.manualNotes || body.manual_notes, 20000),
    label: 'pending',
    ai_endpoint_index: null,
    ai_base_url_host: '',
    ai_provider: '',
    ai_model: '',
    ai_thinking_type: '',
  };

  opportunity.overall_score = calculateOpportunityScore(opportunity);
  return opportunity;
}

async function saveOpportunityWithVector(opportunity, options = {}) {
  const {
    allowMerge = true,
    task = null,
    log = null,
  } = options;

  let opportunityId = null;
  let vector = null;
  let similarOpportunityId = null;

  try {
    if (!isModelLoaded()) {
      log?.('正在加载本地向量模型，首次加载可能需要较长时间...');
    }

    log?.(`正在生成机会向量："${opportunity.title || '未命名机会'}"`);
    vector = await encode(buildOpportunityVectorText(opportunity));
    task?.throwIfCanceled?.();
    log?.('机会向量生成完成，开始相似机会匹配');

    similarOpportunityId = findSimilarDirection(
      vector,
      db.getAllOpportunityVectors(),
      config.SIMILARITY_THRESHOLD,
    );
  } catch (err) {
    log?.(`机会向量处理失败，将按新机会入库：${err.message}`);
  }

  if (allowMerge && similarOpportunityId) {
    opportunityId = similarOpportunityId;
    log?.(`合并至已有机会："${opportunity.title || '未命名机会'}"`);
  } else {
    task?.throwIfCanceled?.();
    opportunityId = db.addOpportunity(opportunity);
    if (vector) {
      db.addOpportunityVector(opportunityId, vector);
    }
    log?.(allowMerge ? `新机会："${opportunity.title || '未命名机会'}"` : `手动机会已入库："${opportunity.title || '未命名机会'}"`);
  }

  return {
    opportunityId,
    merged: Boolean(allowMerge && similarOpportunityId),
    similarOpportunityId: similarOpportunityId || null,
  };
}

function inferSourceType(url) {
  let hostname = '';
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch (err) {
    return 'unknown';
  }

  const host = hostname.replace(/^www\./, '');
  if (host.includes('reddit.com')) return 'reddit';
  if (host.includes('producthunt.com') || host.includes('betalist.com') || host.includes('indiehackers.com')) return 'product';
  if (host.includes('trends.google.com')) return 'trend';
  if (
    host.includes('blackhatworld.com') ||
    host.includes('forum') ||
    host.includes('bbs.') ||
    host.includes('discourse.')
  ) {
    return 'forum';
  }
  if (
    host.includes('linkedin.com') ||
    host.includes('indeed.com') ||
    host.includes('glassdoor.com') ||
    host.includes('zhipin.com') ||
    host.includes('lagou.com') ||
    host.includes('liepin.com') ||
    host.includes('51job.com') ||
    host.includes('zhaopin.com') ||
    host.includes('greenhouse.io') ||
    host.includes('lever.co') ||
    host.includes('workable.com')
  ) {
    return 'job';
  }

  return 'unknown';
}

function resolveSourceType(source) {
  const configured = normalizeSourceType(source?.source_type || 'auto');
  return configured === 'auto' ? inferSourceType(source.url) : configured;
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function analyzePostWithTimeout(args, taskSignal, onEndpointSelected, timeoutMs = 60000) {
  // 正式 AI 请求需要终止底层 HTTP 调用，不能只停止服务端等待。
  const controller = new AbortController();
  let timedOut = false;
  const abortFromTask = () => controller.abort(taskSignal?.reason);
  if (taskSignal?.aborted) {
    abortFromTask();
  } else {
    taskSignal?.addEventListener('abort', abortFromTask, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const result = await analyzePost(...args, controller.signal, onEndpointSelected);
    if (timedOut) throw new AiRequestTimeoutError();
    return result;
  } catch (err) {
    if (timedOut) throw new AiRequestTimeoutError();
    throw err;
  } finally {
    clearTimeout(timer);
    taskSignal?.removeEventListener('abort', abortFromTask);
  }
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
    context: page?.context?.(),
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

function bindSessionCancel(task, getSession) {
  return task?.onCancel(() => {
    const session = getSession();
    return session ? closeBrowserSession(session) : null;
  });
}

async function crawlListPage(page, sourceUrl) {
  return crawler.crawlListPage(page, sourceUrl);
}

async function crawlListPages(page, sourceUrl, maxPages, res, task) {
  task?.throwIfCanceled();
  if (crawler.crawlListPages) {
    return crawler.crawlListPages(page, sourceUrl, maxPages, (pageNumber, url) => {
      task?.throwIfCanceled();
      sendLog(res, `采集入口列表页 ${pageNumber}/${maxPages}：${url}`);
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

async function discoverSourcePosts(source, page, res, task) {
  task?.throwIfCanceled();
  const articleLimit = Math.max(0, Number(source.max_pages ?? 3) || 0);
  const observationDelayHours = normalizeObservationDelayHours(source.observation_delay_hours, 24);
  const discoverLimit = normalizeDiscoverPageLimit(source.discover_page_limit, 1);
  const listPageLimit = 1;
  const stats = {
    sourceId: source.id,
    mode: 'discover',
    articleLimit,
    analyzeLimit: articleLimit,
    discoverLimit,
    discoverPageLimit: discoverLimit,
    maxPages: articleLimit,
    crawledPages: 0,
    links: 0,
    rewritten: 0,
    filtered: 0,
    candidateUrls: 0,
    discovered: 0,
    observedAdded: 0,
    observedExisting: 0,
    dueUrls: 0,
    newUrls: 0,
    queuedUrls: 0,
    processed: 0,
    valuable: 0,
    merged: 0,
    created: 0,
    opportunities: 0,
    hardRejected: 0,
    skipped: 0,
  };

  if (discoverLimit === 0) {
    sendLog(res, `采集源"${source.name}"发现帖子上限为0，跳过发现帖子`);
    return stats;
  }

  sendLog(res, `第一步：发现帖子，从种子页提取帖子URL并加入观察池（复查时间：${observationDelayHours}小时后）`);
  const listResult = await crawlListPages(page, source.url, listPageLimit, res, task);
  task?.throwIfCanceled();
  const urls = listResult.urls;
  stats.crawledPages = listResult.crawledPages;
  const listUrls = Array.isArray(urls) ? urls : [];
  stats.links = listUrls.length;
  sendLog(res, `已采集入口列表页${stats.crawledPages}个，获取到${stats.links}个链接`);

  const rewrittenUrls = rewriteUrls(listUrls, source.id);
  stats.rewritten = rewrittenUrls.length;
  sendLog(res, `URL正则替换和去重后${stats.rewritten}个`);

  const filteredUrls = filterUrls(rewrittenUrls, source.id);
  stats.filtered = filteredUrls.length;
  sendLog(res, `规则过滤后${stats.filtered}个`);

  const existingObservedCount = filteredUrls.filter((url) => db.urlObserved(url)).length;
  const candidateUrls = filteredUrls.filter((url) => !db.urlSeen(url) && !db.postExists(url));
  const discoveredUrls = candidateUrls.slice(0, discoverLimit);
  task?.throwIfCanceled();
  const observedResult = db.addObservedUrls(source.id, discoveredUrls);
  stats.candidateUrls = candidateUrls.length;
  stats.discovered = discoveredUrls.length;
  stats.observedAdded = observedResult.added;
  stats.observedExisting = existingObservedCount + observedResult.existing;
  sendLog(res, `发现可新增观察帖子${stats.candidateUrls}个，本次按发现帖子上限取${stats.discovered}个，新增观察${stats.observedAdded}个，已在观察池${stats.observedExisting}个`);
  const addedUrls = Array.isArray(observedResult.addedUrls) ? observedResult.addedUrls : [];
  if (addedUrls.length > 0) {
    sendLog(res, `本次新增观察URL：\n${addedUrls.join('\n')}`);
  }

  db.updateSourceDiscoveryTime(source.id);

  return stats;
}

function createPreflightTask() {
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let resolveDecision;
  const promise = new Promise((resolve) => {
    resolveDecision = resolve;
  });
  preflightTasks.set(id, {
    id,
    createdAt: Date.now(),
    resolveDecision,
  });
  return { id, promise };
}

async function openPreflightPages(session, entries, task) {
  const opened = [];
  const context = session.context || session.page?.context?.();
  for (let i = 0; i < entries.length; i += 1) {
    task?.throwIfCanceled();
    const entry = entries[i];
    const page = i === 0 ? session.page : await context.newPage();
    try {
      await page.goto(entry.url, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });
      opened.push({ ...entry, opened: true });
    } catch (err) {
      opened.push({ ...entry, opened: false, error: err.message });
    }
  }
  return opened;
}

function getFirstAnalyzeUrl(source) {
  const articleLimit = Math.max(0, Number(source.max_pages ?? 3) || 0);
  if (articleLimit === 0) return null;
  const observationDelayHours = normalizeObservationDelayHours(source.observation_delay_hours, 24);
  const dueItems = db.getDueObservedUrls(source.id, 1, observationDelayHours);
  return dueItems[0]?.url || null;
}

async function runPreflight(session, sources, mode, res, task) {
  task?.throwIfCanceled();
  const entries = sources
    .map((source) => {
      const url = mode === 'analyze' ? getFirstAnalyzeUrl(source) : source.url;
      if (!url) return null;
      return {
        sourceId: source.id,
        sourceName: source.name,
        mode,
        url,
      };
    })
    .filter(Boolean);

  if (entries.length === 0) {
    sendLog(res, '人工确认模式：没有需要预先打开的页面，直接继续任务');
    return;
  }

  const openedPages = await openPreflightPages(session, entries, task);
  task?.throwIfCanceled();
  const preflightTask = createPreflightTask();
  const removeCancelHandler = task?.onCancel(() => preflightTask.resolveDecision('cancel'));
  sendLog(res, '人工确认模式：已打开每个采集源的第一个待执行页面，等待用户确认');
  sendSse(res, {
    type: 'paused_preflight',
    taskId: preflightTask.id,
    pages: openedPages,
    message: '请检查每个页面是否已登录、是否通过 Cloudflare / 真人验证、是否能正常看到内容。',
  });

  const decision = await preflightTask.promise;
  removeCancelHandler?.();
  preflightTasks.delete(preflightTask.id);
  task?.throwIfCanceled();
  if (decision !== 'continue') {
    throw new TaskCanceledError();
  }
  sendLog(res, '人工确认完成，继续执行采集任务');
}

async function analyzeDueSourcePosts(source, page, res, task) {
  task?.throwIfCanceled();
  const sourceType = resolveSourceType(source);
  const hardRejectRules = db.getActiveHardRejectRules();
  const articleLimit = Math.max(0, Number(source.max_pages ?? 3) || 0);
  const observationDelayHours = normalizeObservationDelayHours(source.observation_delay_hours, 24);
  const stats = {
    sourceId: source.id,
    mode: 'analyze',
    sourceType,
    articleLimit,
    analyzeLimit: articleLimit,
    maxPages: articleLimit,
    dueUrls: 0,
    newUrls: 0,
    queuedUrls: 0,
    processed: 0,
    valuable: 0,
    merged: 0,
    created: 0,
    opportunities: 0,
    hardRejected: 0,
    skipped: 0,
  };

  if (articleLimit === 0) {
    sendLog(res, `采集源"${source.name}"分析帖子上限为0，跳过分析到期帖子`);
    return stats;
  }

  sendLog(res, `第二步：分析到期帖子，从观察池取出已达到复查时间的帖子`);
  const dueItems = db.getDueObservedUrls(source.id, articleLimit, observationDelayHours);
  const newUrls = dueItems.map((item) => item.url);
  stats.dueUrls = newUrls.length;
  stats.newUrls = newUrls.length;
  stats.queuedUrls = newUrls.length;
  sendLog(res, `到期帖子${stats.dueUrls}个，本次按分析帖子上限处理${stats.queuedUrls}个`);

  if (stats.queuedUrls === 0) {
    sendLog(res, '没有到期帖子，跳过分析');
    return stats;
  }

  const rejectedSummary = db.getRejectedSummary();

  for (let i = 0; i < newUrls.length; i += 1) {
    task?.throwIfCanceled();
    const url = newUrls[i];
    sendLog(res, `[${i + 1}/${newUrls.length}] ${url}`);

    if (db.postExists(url)) {
      db.markUrlsSeen([url], source.id);
      db.markObservedUrlDone(url);
      stats.skipped += 1;
      sendLog(res, '已入库，跳过');
      continue;
    }

    sendLog(res, '正在打开文章页...');
    let post;
    try {
      post = await withTimeout(crawlPostPage(page, url), 45000, '打开文章页超时');
      task?.throwIfCanceled();
    } catch (err) {
      stats.skipped += 1;
      db.markObservedUrlRetry(url, err.message);
      sendLog(res, `文章页采集失败：${err.message}`);
      continue;
    }

    if (!post.rawContent) {
      stats.skipped += 1;
      db.markObservedUrlRetry(url, '内容为空');
      sendLog(res, '内容为空，跳过');
      continue;
    }

    sendLog(res, `文章页打开完成，标题：${post.title || '无标题'}`);
    sendLog(res, '正在清洗正文...');
    const content = preprocess(post.rawContent, source.id, config.MAX_CONTENT_CHARS);
    if (!content) {
      stats.skipped += 1;
      db.markObservedUrlRetry(url, '清洗后内容为空');
      sendLog(res, '清洗后内容为空，跳过');
      continue;
    }

    sendLog(res, `正文清洗完成，长度${content.length}，正在AI分析...`);
    sendAiContentLog(res, {
      title: post.title,
      url,
      content,
    });
    // analysis: AI 归一化结果；null 表示失败或不可用。
    let analysis;
    // aiMeta 记录本次实际命中的 provider/model/thinking，用于日志与入库归因。
    let aiMeta = null;
    // aiStatus 的生命周期：
    // 1) 初始 unknown，避免默认写成 success 造成状态污染；
    // 2) analyzePost 返回后，以 aiResult.status 为准；
    // 3) 最终写 ai_request_logs 时，只有 analysis 存在才强制 success。
    let aiStatus = 'unknown';
    // duration_ms 从进入 analyzePost 前开始计时，覆盖网络调用与响应解析总耗时。
    const aiStartedAt = Date.now();
    try {
      task?.throwIfCanceled();
      // aiResult: analyzePost 的统一返回包（analysis/aiMeta/error/status）。
      const aiResult = await analyzePostWithTimeout(
        [
          post.title,
          content,
          rejectedSummary,
          sourceType,
        ],
        task?.abortController?.signal,
        (selectedMeta) => {
          // 请求超时时 analyzePost 来不及返回结果，回调仍能提供实际命中的 endpoint。
          aiMeta = selectedMeta;
        },
      );
      analysis = aiResult?.analysis || null;
      aiMeta = aiResult?.aiMeta || null;
      aiStatus = aiResult?.status || 'unknown';
      task?.throwIfCanceled();
      if (aiResult?.error) {
        // analyzePost 已区分 parse_error/config_error/ai_error，
        // 这里优先沿用 aiStatus，避免把细分状态误覆盖成 ai_error。
        // errorMessage: 可读错误信息，优先取 Error.message。
        const errorMessage = aiResult.error?.message || String(aiResult.error);
        stats.skipped += 1;
        db.addAiRequestLog({
          source_id: source.id,
          post_url: url,
          post_title: post.title || '',
          ai_endpoint_index: aiMeta?.endpoint_index,
          ai_base_url_host: aiMeta?.base_url_host || '',
          ai_provider: aiMeta?.provider || '',
          ai_model: aiMeta?.model || '',
          ai_thinking_type: aiMeta?.thinking_type || '',
          request_type: 'analysis',
          // 失败场景明确记录 is_valuable=null，与“无价值(0)”做语义隔离。
          is_valuable: null,
          error_message: errorMessage,
          status: aiStatus || 'ai_error',
          duration_ms: Date.now() - aiStartedAt,
          opportunity_count: null,
        });
        db.markObservedUrlRetry(url, errorMessage);
        sendLog(res, `AI分析失败：${errorMessage}`);
        continue;
      }
      task?.throwIfCanceled();
    } catch (err) {
      task?.throwIfCanceled();
      stats.skipped += 1;
      // AI请求异常也要落日志，避免只看到“失败数量”却不知道是哪套模型失败。
      const errorMessage = err.message || String(err);
      // status: 区分超时与普通接口错误，便于后续统计与重试策略分层。
      const status = err?.code === 'AI_TIMEOUT' ? 'timeout' : 'ai_error';
      db.addAiRequestLog({
        source_id: source.id,
        post_url: url,
        post_title: post.title || '',
        ai_endpoint_index: aiMeta?.endpoint_index,
        ai_base_url_host: aiMeta?.base_url_host || '',
        ai_provider: aiMeta?.provider || '',
        ai_model: aiMeta?.model || '',
        ai_thinking_type: aiMeta?.thinking_type || '',
        request_type: 'analysis',
        is_valuable: null,
        error_message: errorMessage,
        status,
        duration_ms: Date.now() - aiStartedAt,
        opportunity_count: null,
      });
      db.markObservedUrlRetry(url, errorMessage);
      sendLog(res, `AI分析失败：${errorMessage}`);
      continue;
    }

    db.addAiRequestLog({
      source_id: source.id,
      post_url: url,
      post_title: post.title || '',
      ai_endpoint_index: aiMeta?.endpoint_index,
      ai_base_url_host: aiMeta?.base_url_host || '',
      ai_provider: aiMeta?.provider || '',
      ai_model: aiMeta?.model || '',
      ai_thinking_type: aiMeta?.thinking_type || '',
      request_type: 'analysis',
      // 三态语义：
      // 1 = AI 明确有价值；0 = AI 明确无价值；null = 没拿到有效 analysis。
      is_valuable: analysis ? (analysis.is_valuable ? 1 : 0) : null,
      error_message: analysis
        ? ''
        : (aiStatus === 'empty_response'
          ? 'AI响应为空'
          : (aiStatus === 'parse_error'
            ? 'AI返回内容解析失败'
            : (aiStatus === 'format_error'
              ? 'AI返回JSON不符合分析格式'
              : (aiStatus === 'config_error' ? '未设置可用AI接口配置' : 'AI分析失败')))),
      status: analysis ? 'success' : aiStatus,
      duration_ms: Date.now() - aiStartedAt,
      // opportunity_count 语义：
      // - 有价值：记录 directions 数量（最少1）
      // - 无价值：0
      // - 无有效 analysis：null，不参与平均机会数统计
      opportunity_count: analysis
        ? (analysis.is_valuable ? (Array.isArray(analysis.directions) ? analysis.directions.length : 1) : 0)
        : null,
    });
    if (aiMeta) {
      // SSE 输出当前路由，便于实时观察随机分配是否符合预期。
      sendLog(res, `AI路由：${aiMeta.provider}/${aiMeta.model} (thinking=${aiMeta.thinking_type})`);
    }

    if (!analysis) {
      stats.skipped += 1;
      // seen_urls.last_error 也按状态写更可读的失败原因，便于后续重试排查。
      // retryReason: 写入 seen_urls.last_error 的标准化失败文案。
      const retryReason = aiStatus === 'empty_response'
        ? 'AI响应为空'
        : (aiStatus === 'parse_error'
          ? 'AI返回内容解析失败'
          : (aiStatus === 'format_error'
            ? 'AI返回JSON不符合分析格式'
            : (aiStatus === 'config_error' ? '未设置可用AI接口配置' : 'AI分析失败')));
      db.markObservedUrlRetry(url, retryReason);
      sendLog(res, `AI分析失败：${retryReason}`);
      continue;
    }

    sendLog(res, 'AI分析完成');

    if (!analysis.is_valuable) {
      db.markUrlsSeen([url], source.id);
      db.markObservedUrlDone(url);
      stats.processed += 1;
      sendLog(res, '无价值跳过');
      continue;
    }

    const rawOpportunities = Array.isArray(analysis.directions) ? analysis.directions : [analysis];
    const opportunities = rawOpportunities
      .map((opportunity) => ({
        ...opportunity,
        origin_type: 'system',
        source_type: analysis.source_type || sourceType,
        // 将 AI 路由写入机会记录，后续可按机会质量统计最佳 provider/model/thinking 组合。
        ai_endpoint_index: aiMeta?.endpoint_index,
        ai_base_url_host: aiMeta?.base_url_host || '',
        ai_provider: aiMeta?.provider || '',
        ai_model: aiMeta?.model || '',
        ai_thinking_type: aiMeta?.thinking_type || '',
        overall_score: calculateOpportunityScore(opportunity),
        label: 'pending',
      }))
      .filter((opportunity) => {
        const rejected = hardRejectOpportunity(opportunity, hardRejectRules);
        if (rejected) {
          stats.hardRejected += 1;
          sendLog(res, `硬过滤拒绝机会"${opportunity.title || '未命名'}"`);
        }
        return !rejected;
      });

    if (opportunities.length === 0) {
      db.markUrlsSeen([url], source.id);
      db.markObservedUrlDone(url);
      stats.processed += 1;
      sendLog(res, 'AI返回机会均被硬过滤，跳过入库');
      continue;
    }

    task?.throwIfCanceled();
    const postRecord = db.addPost(source.id, url, post.title, 1);

    for (const opportunity of opportunities) {
      task?.throwIfCanceled();
      const saveResult = await saveOpportunityWithVector(opportunity, {
        allowMerge: true,
        task,
        log: (message) => sendLog(res, message),
      });
      const opportunityId = saveResult.opportunityId;

      if (saveResult.merged) {
        stats.merged += 1;
      } else {
        stats.created += 1;
      }
      db.addPostOpportunity(postRecord.id, opportunityId);
      stats.opportunities += 1;

    }

    db.markUrlsSeen([url], source.id);
    db.markObservedUrlDone(url);
    stats.processed += 1;
    stats.valuable += 1;
  }

  if (stats.processed > 0) {
    const hitRate = stats.valuable / stats.processed;
    db.updateSourceAnalyzeStats(source.id, hitRate);
  }

  return stats;
}

async function processSource(source, page, res, task) {
  task?.throwIfCanceled();
  const discoverStats = await discoverSourcePosts(source, page, res, task);
  task?.throwIfCanceled();
  const analyzeStats = await analyzeDueSourcePosts(source, page, res, task);

  return {
    sourceId: source.id,
    mode: 'combined',
    discover: discoverStats,
    analyze: analyzeStats,
  };
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

app.get('/api/sources', (req, res) => {
  res.json(db.getSources());
});

app.post('/api/preflight/:id/continue', (req, res) => {
  const task = preflightTasks.get(req.params.id);
  if (!task) {
    return res.status(404).json({ error: 'preflight_task_not_found' });
  }
  task.resolveDecision('continue');
  res.json({ ok: true });
});

app.post('/api/preflight/:id/cancel', (req, res) => {
  const task = preflightTasks.get(req.params.id);
  if (!task) {
    return res.status(404).json({ error: 'preflight_task_not_found' });
  }
  task.resolveDecision('cancel');
  res.json({ ok: true });
});

app.post('/api/sources', (req, res) => {
  try {
    const name = requireString(req.body.name, 'name', 120);
    const url = normalizeHttpUrl(req.body.url);
    const analyzeLimit = normalizeMaxPages(req.body.analyzeLimit ?? req.body.maxPages, 3);
    const discoverPageLimit = normalizeDiscoverPageLimit(req.body.discoverPageLimit, 1);
    const sourceType = normalizeSourceType(req.body.sourceType || req.body.source_type || 'auto');
    const observationDelayHours = normalizeObservationDelayHours(req.body.observationDelayHours, 24);
    const existing = db.getSources().find((source) => source.url === url);
    const source = db.addSource(name, url, analyzeLimit, sourceType, observationDelayHours, discoverPageLimit);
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

app.post('/api/sources/:id/crawl-settings', (req, res) => {
  let analyzeLimit;
  let observationDelayHours;
  let discoverPageLimit;
  try {
    analyzeLimit = normalizeMaxPages(req.body.analyzeLimit ?? req.body.maxPages, 3);
    observationDelayHours = normalizeObservationDelayHours(req.body.observationDelayHours, 24);
    discoverPageLimit = normalizeDiscoverPageLimit(req.body.discoverPageLimit, 1);
  } catch (err) {
    return badRequest(res, err.message);
  }

  db.updateSourceCrawlSettings(req.params.id, analyzeLimit, observationDelayHours, discoverPageLimit);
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

app.delete('/api/database/reset', (req, res) => {
  if (req.body.confirm !== true || req.body.phrase !== 'RESET DATABASE') {
    return badRequest(res, 'reset confirmation is required');
  }

  const result = db.resetDatabase();
  res.json({ ok: true, result });
});

async function testAiEndpointWithTimeout(index) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 60000);
  let result;
  try {
    result = await testAiEndpoint(index, controller.signal);
    if (timedOut) {
      result = {
        ...result,
        ok: false,
        status: 'timeout',
        duration_ms: 60000,
        error_message: 'AI接口检测超时',
      };
    }
  } catch (err) {
    result = {
      index,
      ok: false,
      status: timedOut ? 'timeout' : 'ai_error',
      duration_ms: timedOut ? 60000 : null,
      error_message: err.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }

  const endpoint = getSafeAiEndpointConfigs()[index] || {};
  const aiMeta = result.aiMeta || {};
  db.addAiRequestLog({
    source_id: null,
    post_url: '',
    post_title: '[设置页 endpoint 检测]',
    ai_endpoint_index: aiMeta.endpoint_index ?? endpoint.index,
    ai_base_url_host: aiMeta.base_url_host || endpoint.baseURLHost || '',
    ai_provider: aiMeta.provider || endpoint.provider || '',
    ai_model: aiMeta.model || endpoint.model || '',
    ai_thinking_type: aiMeta.thinking_type || endpoint.thinkingType || '',
    request_type: 'test',
    status: result.status,
    is_valuable: null,
    opportunity_count: null,
    duration_ms: result.duration_ms,
    error_message: result.error_message || '',
  });
  return result;
}

app.get('/api/settings/ai-endpoints', (req, res) => {
  const endpoints = getSafeAiEndpointConfigs();
  res.json({
    listedCount: endpoints.length,
    configuredCount: endpoints.filter((endpoint) => endpoint.usable).length,
    endpoints,
  });
});

app.post('/api/settings/ai-endpoints/:index/test', asyncHandler(async (req, res) => {
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= getSafeAiEndpointConfigs().length) {
    return badRequest(res, 'invalid ai endpoint index');
  }

  res.json(await testAiEndpointWithTimeout(index));
}));

app.post('/api/settings/ai-endpoints/test-all', asyncHandler(async (req, res) => {
  const endpoints = getSafeAiEndpointConfigs();
  const results = [];
  for (const endpoint of endpoints) {
    results.push(await testAiEndpointWithTimeout(endpoint.index));
  }
  res.json({ results });
}));

app.get('/api/ai-endpoint-stats', (req, res) => {
  res.json(db.getAiEndpointStats());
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

app.delete('/api/sources/:id/observed-url', (req, res) => {
  const source = db.getSourceById(req.params.id);
  if (!source) {
    return res.status(404).json({ error: 'source_not_found' });
  }

  let url;
  try {
    url = normalizeHttpUrl(req.body.url);
  } catch (err) {
    return badRequest(res, err.message);
  }

  const result = db.deleteObservedUrl(source.id, url);
  res.json({ ok: true, deleted: result.changes });
});

app.get('/api/sources/:sid/url-rules', (req, res) => {
  res.json(db.getUrlRules(req.params.sid));
});

app.post('/api/sources/:sid/url-rules', (req, res) => {
  const { ruleType } = req.body;
  if (!URL_RULE_TYPES.has(ruleType)) {
    return badRequest(res, 'invalid ruleType');
  }

  let pattern;
  try {
    pattern = requireString(req.body.pattern, 'pattern', 2000);
    parseRegexPattern(pattern);
  } catch (err) {
    return badRequest(res, err.message);
  }

  const description = String(req.body.description || '').trim().slice(0, 500);
  const result = db.addUrlRule(req.params.sid, ruleType, 'regex', pattern, description);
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

app.post('/api/sources/:sid/url-pipeline-test', asyncHandler(async (req, res) => {
  const source = db.getSourceById(req.params.sid);
  if (!source) {
    return res.status(404).json({ error: 'source_not_found' });
  }

  let url;
  try {
    url = normalizeHttpUrl(req.body.url);
  } catch (err) {
    return badRequest(res, err.message);
  }

  let session = null;
  try {
    session = await launchBrowserSession();
    const listResult = crawler.crawlListPages
      ? await crawler.crawlListPages(session.page, url, 1)
      : { urls: await crawler.crawlListPage(session.page, url), crawledPages: 1 };
    const extractedUrls = Array.isArray(listResult.urls) ? listResult.urls : [];
    const filterRows = testUrlRules(extractedUrls, db.getUrlRules(source.id));
    const filteredUrls = filterRows.filter((row) => row.passed).map((row) => row.url);
    const replaceRows = testUrlReplaceRules(filteredUrls, db.getUrlReplaceRules(source.id));
    const replacedUrls = replaceRows.filter((row) => row.valid).map((row) => row.url);

    res.json({
      ok: true,
      url,
      crawledPages: listResult.crawledPages || 1,
      extractedCount: extractedUrls.length,
      filter: {
        total: filterRows.length,
        passedCount: filteredUrls.length,
        filteredCount: filterRows.length - filteredUrls.length,
        urls: filteredUrls,
      },
      replace: {
        total: replaceRows.length,
        validCount: replacedUrls.length,
        invalidCount: replaceRows.length - replacedUrls.length,
        urls: replacedUrls,
      },
    });
  } finally {
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.get('/api/sources/:sid/url-replace-rules', (req, res) => {
  res.json(db.getUrlReplaceRules(req.params.sid));
});

app.post('/api/sources/:sid/url-replace-rules', (req, res) => {
  let pattern;
  try {
    pattern = requireString(req.body.pattern, 'pattern', 2000);
    parseRegexPattern(pattern, 'g');
  } catch (err) {
    return badRequest(res, err.message);
  }

  const replacement = String(req.body.replacement ?? '').slice(0, 2000);
  const description = String(req.body.description || '').trim().slice(0, 500);
  const result = db.addUrlReplaceRule(req.params.sid, pattern, replacement, description);
  const rule = db.getUrlReplaceRuleById(result.lastInsertRowid);
  res.json({ ok: true, id: result.lastInsertRowid, rule });
});

app.post('/api/url-replace-rules/:id/toggle', (req, res) => {
  db.toggleUrlReplaceRule(req.params.id, req.body.isActive);
  res.json({ ok: true });
});

app.delete('/api/url-replace-rules/:id', (req, res) => {
  db.deleteUrlReplaceRule(req.params.id);
  res.json({ ok: true });
});

app.post('/api/sources/:sid/url-replace-rules/test', (req, res) => {
  const rules = db.getUrlReplaceRules(req.params.sid);
  const urls = Array.isArray(req.body.urls) ? req.body.urls.map((url) => String(url).trim()).filter(Boolean) : [];
  res.json(testUrlReplaceRules(urls, rules));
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
  const rule = db.addCleanRule(req.params.sid, ruleType, pattern, description);
  res.json({ ok: true, id: rule.id, rule });
});

app.post('/api/clean-rules/:id/toggle', (req, res) => {
  db.toggleCleanRule(req.params.id, req.body.isActive);
  res.json({ ok: true });
});

app.delete('/api/clean-rules/:id', (req, res) => {
  db.deleteCleanRule(req.params.id);
  res.json({ ok: true });
});

app.post('/api/sources/:sid/clean-rules/test', asyncHandler(async (req, res) => {
  const source = db.getSourceById(req.params.sid);
  if (!source) {
    return res.status(404).json({ error: 'source_not_found' });
  }

  let url;
  try {
    url = normalizeHttpUrl(req.body.url);
  } catch (err) {
    return badRequest(res, err.message);
  }

  let session = null;
  try {
    session = await launchBrowserSession();
    const post = await withTimeout(crawlPostPage(session.page, url), 45000, '打开测试页面超时');
    const cleanedContent = preprocess(post.rawContent, source.id, config.MAX_CONTENT_CHARS);
    const cleanSteps = debugCleanHtml(post.rawContent, db.getCleanRules(source.id), config.MAX_CONTENT_CHARS);

    res.json({
      ok: true,
      url,
      title: post.title || '',
      rawLength: String(post.rawContent || '').length,
      cleanedLength: cleanedContent.length,
      maxChars: config.MAX_CONTENT_CHARS,
      cleanedContent,
      cleanSteps,
    });
  } finally {
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/sources/:sid/discover-test', asyncHandler(async (req, res) => {
  const source = db.getSourceById(req.params.sid);
  if (!source) {
    return res.status(404).json({ error: 'source_not_found' });
  }

  let url;
  try {
    url = normalizeHttpUrl(req.body.url);
  } catch (err) {
    return badRequest(res, err.message);
  }

  const discoverLimit = normalizeDiscoverPageLimit(source.discover_page_limit, 1);
  let session = null;
  try {
    session = await launchBrowserSession();
    const listResult = crawler.crawlListPages
      ? await crawler.crawlListPages(session.page, url, 1)
      : { urls: await crawler.crawlListPage(session.page, url), crawledPages: 1 };
    const listUrls = Array.isArray(listResult.urls) ? listResult.urls : [];
    const rewrittenUrls = rewriteUrls(listUrls, source.id);
    const filteredUrls = filterUrls(rewrittenUrls, source.id);
    const existingObservedUrls = filteredUrls.filter((item) => db.urlObserved(item));
    const candidateUrls = filteredUrls.filter((item) => !db.urlSeen(item) && !db.postExists(item));
    const wouldAddUrls = candidateUrls.slice(0, discoverLimit);

    res.json({
      ok: true,
      sourceId: source.id,
      url,
      discoverLimit,
      crawledPages: listResult.crawledPages || 1,
      links: listUrls.length,
      extractedUrls: listUrls,
      rewritten: rewrittenUrls.length,
      filtered: filteredUrls.length,
      candidateCount: candidateUrls.length,
      existingObservedCount: existingObservedUrls.length,
      wouldAddCount: wouldAddUrls.length,
      wouldAddUrls,
    });
  } finally {
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/crawl/source/:sourceId', asyncHandler(async (req, res) => {
  const task = setupSse(req, res);

  let session = null;
  const unbindSessionCancel = bindSessionCancel(task, () => session);
  try {
    const source = db.getSourceById(req.params.sourceId);
    if (!source) {
      sendSse(res, { type: 'done', stats: { error: 'source_not_found' } });
      res.end();
      return;
    }

    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');
    await runPreflight(session, [source], 'discover', res, task);

    const stats = await processSource(source, session.page, res, task);
    await closeBrowserSession(session);
    session = null;

    appendRuntimeLog(`采集完成：${JSON.stringify(stats)}`);
    sendSse(res, { type: 'done', stats });
    res.end();
  } catch (err) {
    if (err instanceof TaskCanceledError || task.canceled) {
      sendLog(res, err.message);
      sendSse(res, { type: 'done', stats: { canceled: true } });
      res.end();
      return;
    }
    console.error('[采集] 失败:', err);
    sendLog(res, `采集失败：${err.message}`);
    appendRuntimeLog(`采集完成：${JSON.stringify({ error: err.message })}`);
    sendSse(res, { type: 'done', stats: { error: err.message } });
    res.end();
  } finally {
    unbindSessionCancel?.();
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/crawl/source/:sourceId/discover', asyncHandler(async (req, res) => {
  const task = setupSse(req, res);

  let session = null;
  const unbindSessionCancel = bindSessionCancel(task, () => session);
  try {
    const source = db.getSourceById(req.params.sourceId);
    if (!source) {
      sendSse(res, { type: 'done', stats: { error: 'source_not_found' } });
      res.end();
      return;
    }

    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');
    await runPreflight(session, [source], 'discover', res, task);

    const stats = await discoverSourcePosts(source, session.page, res, task);
    await closeBrowserSession(session);
    session = null;

    appendRuntimeLog(`发现帖子完成：${JSON.stringify(stats)}`);
    sendSse(res, { type: 'done', stats });
    res.end();
  } catch (err) {
    if (err instanceof TaskCanceledError || task.canceled) {
      sendLog(res, err.message);
      sendSse(res, { type: 'done', stats: { canceled: true } });
      res.end();
      return;
    }
    console.error('[发现帖子] 失败:', err);
    sendLog(res, `发现帖子失败：${err.message}`);
    appendRuntimeLog(`发现帖子完成：${JSON.stringify({ error: err.message })}`);
    sendSse(res, { type: 'done', stats: { error: err.message } });
    res.end();
  } finally {
    unbindSessionCancel?.();
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/crawl/source/:sourceId/analyze', asyncHandler(async (req, res) => {
  const task = setupSse(req, res);

  let session = null;
  const unbindSessionCancel = bindSessionCancel(task, () => session);
  try {
    const source = db.getSourceById(req.params.sourceId);
    if (!source) {
      sendSse(res, { type: 'done', stats: { error: 'source_not_found' } });
      res.end();
      return;
    }

    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');
    await runPreflight(session, [source], 'analyze', res, task);

    const stats = await analyzeDueSourcePosts(source, session.page, res, task);
    await closeBrowserSession(session);
    session = null;

    appendRuntimeLog(`分析到期帖子完成：${JSON.stringify(stats)}`);
    sendSse(res, { type: 'done', stats });
    res.end();
  } catch (err) {
    if (err instanceof TaskCanceledError || task.canceled) {
      sendLog(res, err.message);
      sendSse(res, { type: 'done', stats: { canceled: true } });
      res.end();
      return;
    }
    console.error('[分析到期帖子] 失败:', err);
    sendLog(res, `分析到期帖子失败：${err.message}`);
    appendRuntimeLog(`分析到期帖子完成：${JSON.stringify({ error: err.message })}`);
    sendSse(res, { type: 'done', stats: { error: err.message } });
    res.end();
  } finally {
    unbindSessionCancel?.();
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/crawl/all', asyncHandler(async (req, res) => {
  const task = setupSse(req, res);

  let session = null;
  const allStats = [];
  const unbindSessionCancel = bindSessionCancel(task, () => session);

  try {
    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');

    const sources = getActiveSources();
    await runPreflight(session, sources, 'discover', res, task);
    for (const source of sources) {
      task.throwIfCanceled();
      sendLog(res, `开始采集：${source.name}`);
      const stats = await processSource(source, session.page, res, task);
      allStats.push(stats);
    }

    await closeBrowserSession(session);
    session = null;

    appendRuntimeLog(`采集完成：${JSON.stringify({ sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { sources: allStats } });
    res.end();
  } catch (err) {
    if (err instanceof TaskCanceledError || task.canceled) {
      sendLog(res, err.message);
      sendSse(res, { type: 'done', stats: { canceled: true, sources: allStats } });
      res.end();
      return;
    }
    console.error('[采集] 失败:', err);
    sendLog(res, `采集失败：${err.message}`);
    appendRuntimeLog(`采集完成：${JSON.stringify({ error: err.message, sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { error: err.message, sources: allStats } });
    res.end();
  } finally {
    unbindSessionCancel?.();
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/crawl/all/discover', asyncHandler(async (req, res) => {
  const task = setupSse(req, res);

  let session = null;
  const allStats = [];
  const unbindSessionCancel = bindSessionCancel(task, () => session);

  try {
    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');

    const sources = getActiveSources();
    await runPreflight(session, sources, 'discover', res, task);
    for (const source of sources) {
      task.throwIfCanceled();
      sendLog(res, `开始发现帖子：${source.name}`);
      const stats = await discoverSourcePosts(source, session.page, res, task);
      allStats.push(stats);
    }

    await closeBrowserSession(session);
    session = null;

    appendRuntimeLog(`发现帖子完成：${JSON.stringify({ sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { sources: allStats } });
    res.end();
  } catch (err) {
    if (err instanceof TaskCanceledError || task.canceled) {
      sendLog(res, err.message);
      sendSse(res, { type: 'done', stats: { canceled: true, sources: allStats } });
      res.end();
      return;
    }
    console.error('[发现帖子] 失败:', err);
    sendLog(res, `发现帖子失败：${err.message}`);
    appendRuntimeLog(`发现帖子完成：${JSON.stringify({ error: err.message, sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { error: err.message, sources: allStats } });
    res.end();
  } finally {
    unbindSessionCancel?.();
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/crawl/all/analyze', asyncHandler(async (req, res) => {
  const task = setupSse(req, res);

  let session = null;
  const allStats = [];
  const unbindSessionCancel = bindSessionCancel(task, () => session);

  try {
    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');

    const sources = getActiveSources();
    await runPreflight(session, sources, 'analyze', res, task);
    for (const source of sources) {
      task.throwIfCanceled();
      sendLog(res, `开始分析到期帖子：${source.name}`);
      const stats = await analyzeDueSourcePosts(source, session.page, res, task);
      allStats.push(stats);
    }

    await closeBrowserSession(session);
    session = null;

    appendRuntimeLog(`分析到期帖子完成：${JSON.stringify({ sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { sources: allStats } });
    res.end();
  } catch (err) {
    if (err instanceof TaskCanceledError || task.canceled) {
      sendLog(res, err.message);
      sendSse(res, { type: 'done', stats: { canceled: true, sources: allStats } });
      res.end();
      return;
    }
    console.error('[分析到期帖子] 失败:', err);
    sendLog(res, `分析到期帖子失败：${err.message}`);
    appendRuntimeLog(`分析到期帖子完成：${JSON.stringify({ error: err.message, sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { error: err.message, sources: allStats } });
    res.end();
  } finally {
    unbindSessionCancel?.();
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.get('/api/hard-reject-rules', (req, res) => {
  res.json(db.getHardRejectRules());
});

app.post('/api/hard-reject-rules', (req, res) => {
  let keyword;
  try {
    keyword = requireString(req.body.keyword, 'keyword', 200);
  } catch (err) {
    return badRequest(res, err.message);
  }

  const description = String(req.body.description || '').trim().slice(0, 500);
  const result = db.addHardRejectRule(keyword, description);
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.post('/api/hard-reject-rules/:id/toggle', (req, res) => {
  db.toggleHardRejectRule(req.params.id, req.body.isActive);
  res.json({ ok: true });
});

app.delete('/api/hard-reject-rules/:id', (req, res) => {
  db.deleteHardRejectRule(req.params.id);
  res.json({ ok: true });
});

app.get('/api/opportunities', (req, res) => {
  res.json(db.getOpportunities({
    page: req.query.page,
    pageSize: req.query.pageSize,
    titleKeyword: String(req.query.titleKeyword || '').trim().slice(0, 10),
    minScore: req.query.minScore,
    originType: req.query.originType,
    sourceType: req.query.sourceType,
    opportunityType: req.query.opportunityType,
    marketStage: req.query.marketStage,
    label: req.query.label,
    maxSalesDependency: req.query.maxSalesDependency,
    minAutomationPotential: req.query.minAutomationPotential,
    minAssetPotential: req.query.minAssetPotential,
  }));
});

app.post('/api/opportunities', asyncHandler(async (req, res) => {
  let opportunity;
  try {
    opportunity = buildManualOpportunityPayload(req.body);
  } catch (err) {
    return badRequest(res, err.message);
  }
  const saveResult = await saveOpportunityWithVector(opportunity, {
    // 手动机会先保留为独立记录，避免用户备注在自动合并时被静默吞掉。
    allowMerge: false,
  });

  const record = db.getOpportunityById(saveResult.opportunityId);
  res.json({
    ok: true,
    opportunity: record,
    similarOpportunityId: saveResult.similarOpportunityId,
  });
}));

app.get('/api/opportunities/:id/posts', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid opportunity id');
  }

  const opportunity = db.getOpportunityById(id);
  if (!opportunity) {
    return res.status(404).json({ error: 'opportunity_not_found' });
  }

  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 20;
  res.json(db.getOpportunityPosts(id, page, pageSize));
});

app.get('/api/opportunities/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid opportunity id');
  }

  const opportunity = db.getOpportunityById(id);
  if (!opportunity) {
    return res.status(404).json({ error: 'opportunity_not_found' });
  }

  res.json(opportunity);
});

app.post('/api/opportunities/:id/label', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid opportunity id');
  }

  const label = String(req.body.label || '').trim();
  if (!OPPORTUNITY_LABELS.has(label)) {
    return badRequest(res, 'invalid label');
  }

  const opportunity = db.getOpportunityById(id);
  if (!opportunity) {
    return res.status(404).json({ error: 'opportunity_not_found' });
  }

  const reason = String(req.body.reason || '').trim().slice(0, 10000);
  const shouldSaveReason = label === 'rejected' || label === 'ai_rejected';
  db.updateOpportunityLabel(id, label, shouldSaveReason ? reason : undefined);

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

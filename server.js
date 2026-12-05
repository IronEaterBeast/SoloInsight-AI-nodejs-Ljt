const fs = require('fs');
const path = require('path');
const express = require('express');

const config = require('./config');
const db = require('./db');
const { filterUrls, testUrlRules } = require('./urlFilter');
const { rewriteUrls, testUrlReplaceRules } = require('./urlRewriter');
const { parseRegexPattern } = require('./regexPattern');
const { debugCleanHtml, preprocess } = require('./cleaner');
const { extractRadarItems, normalizeRadarName } = require('./radarExtractor');
const {
  getAiEndpoints,
  getSafeAiEndpointConfigs,
  testAiEndpoint,
} = require('./ai');
const {
  encode,
  findSimilarDirection,
  buildOpportunityVectorText,
  isModelLoaded,
} = require('./vectorizer');
const crawler = require('./crawler');
const { signalEndpoint } = require('./signalExtractor');
const { DAY, weekKey, clusterOptions, clusterSignals, selectEvidence, gradeDemand } = require('./signalClusters');
const { requestDemandBrief, evaluateDemandBrief } = require('./demandBrief');
const { intakeSinglePost } = require('./singlePostIntake');
const { createBlacklistEntry, matchBlacklistBeforeBrief, matchBlacklistAfterBrief } = require('./opportunityBlacklist');
const { randomUUID } = require('node:crypto');
const { createCrawlCompletion, executeWindowsPowerAction, validAction, summarizeCrawl, crawlModeNames } = require('./crawlCompletion');
const { getSimilarDemandReferences, indexHistoricalSignals, indexSignal } = require('./signalReferences');
const { formatLogEvent, createCrawlTrace, failureSummary, ms, performance } = require('./crawlTrace');

const { createRouter: createBusinessRouter } = require('./business/routes');
const { registerReprocess } = require('./business/reprocess');
const { createIntake: createBusinessIntake } = require('./business/intake');
const { analysisType } = require('./sourceAnalysis');
const { createTrends } = require('./trends');

const app = express();
app.locals.executePowerAction = executeWindowsPowerAction;
const crawlCompletion = createCrawlCompletion({ execute: (action) => app.locals.executePowerAction(action) });

function isLocalPowerRequest(req) {
  // Require the app's same-origin request header and a loopback host and peer.
  return req.get('X-Crawl-Power') === 'local'
    && /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(req.hostname)
    && /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress);
}

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

db.initDb();
const businessStore = db.getBusinessStore();
businessStore.recoverInterrupted();
const businessIntake = createBusinessIntake({ store: businessStore, preprocess, maxChars: config.MAX_CONTENT_CHARS });
const trends = createTrends({ store: db.initTrendsStore(), hardRejectRules: db.getActiveHardRejectRules });
app.use('/api/trends', trends.router);
const businessRouter = createBusinessRouter(businessStore);
registerReprocess(businessRouter, {
  store: businessStore, intake: businessIntake, getSource: db.getSourceById, getPages: db.listPagesBySourceId,
  getEndpoint: () => getPostAnalysisEndpoints().endpoint,
  start: () => crawlCompletion.start(), finish: () => crawlCompletion.finish({}, false),
  setupSse, preflight: runPreflight, launch: launchBrowserSession, close: closeBrowserSession,
  crawl: (page, url) => withTimeout(crawlPostPage(page, url), 45000, '打开文章页超时'), send: sendSse,
  setActiveTask: (task) => {
    activeCrawlTask = task ? { id: randomUUID(), task } : undefined;
    return activeCrawlTask?.id;
  },
});
app.use('/api/business', businessRouter);
db.markInterruptedSignalClusters();
db.expireExperiments();
setInterval(() => db.expireExperiments(), 60_000).unref();
const experimentLimit = Math.max(1, Math.floor(Number(process.env.EXPERIMENT_LIMIT) || 2));

function getSelectedAiEndpointIds() {
  const usableIds = new Set(getAiEndpoints().map((endpoint) => endpoint.id));
  const saved = db.getAppSetting('analysis_ai_endpoint_ids');
  if (!saved) {
    const initial = [...usableIds];
    db.setAppSetting('analysis_ai_endpoint_ids', JSON.stringify(initial));
    return initial;
  }
  try {
    return JSON.parse(saved).map(String).filter((id) => usableIds.has(id));
  } catch (err) {
    return [];
  }
}

function getPostAnalysisEndpoints(selectedIds = getSelectedAiEndpointIds()) {
  const selectedId = selectedIds[0];
  const resolve = (override) => {
    const id = override || selectedId;
    return id ? signalEndpoint(id) : undefined;
  };
  return {
    endpoint: resolve(config.SIGNAL_AI_ENDPOINT_ID),
    briefEndpoint: resolve(config.SIGNAL_SYNTHESIS_ENDPOINT_ID),
  };
}

const runtimeLogDir = path.join(__dirname, 'runtime-logs-delete-periodically');
const preflightTasks = new Map();

function appendRuntimeLog(message) {
  try {
    fs.mkdirSync(runtimeLogDir, { recursive: true });
    const date = message.slice(1, 11);
    const logPath = path.join(runtimeLogDir, `${date}.log`);
    fs.appendFileSync(logPath, `${message}\n`, 'utf8');
  } catch (err) {
    console.error('[日志] 写入运行日志失败:', err);
  }
}

function sendSse(res, payload) {
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

const logSecrets = () => getAiEndpoints().map(({ apiKey }) => apiKey);

function deliverLog(res, event) {
  appendRuntimeLog(event.message);
  sendSse(res, event);
}

function sendLog(res, message, level = 'info') {
  deliverLog(res, formatLogEvent(message, { level, secrets: logSecrets() }));
}

class TaskCanceledError extends Error {
  constructor(message = '任务已取消') {
    super(message);
    this.name = 'TaskCanceledError';
  }
}

function normalizeCrawlPageErrorMessage(err) {
  const message = String(err?.message || err || '');
  if (message === 'primary_page_url_conflict') return '该 URL 已被其他规则组作为主入口使用';
  if (message === 'cannot_delete_last_page') return '不能删除最后一个入口页，请先删除整个规则组';
  if (message === 'cannot_disable_last_active_page') return '不能禁用最后一个启用中的入口页';
  return message;
}

function setupSse(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const task = {
    cancelReason: null,
    get canceled() { return this.cancelReason !== null; },
    abortController: new AbortController(),
    cancelHandlers: new Set(),
    throwIfCanceled() {
      if (this.canceled) throw new TaskCanceledError();
    },
    onCancel(handler) {
      this.cancelHandlers.add(handler);
      return () => this.cancelHandlers.delete(handler);
    },
    cancel(reason) {
      if (this.canceled) return;
      this.cancelReason = reason;
      this.abortController.abort();
      for (const handler of this.cancelHandlers) {
        Promise.resolve()
          .then(handler)
          .catch((err) => console.error('[任务取消] 清理失败:', err));
      }
    },
  };

  res.once('close', () => {
    if (res.writableEnded) return;
    sendLog(res, 'SSE连接已关闭，取消后端采集任务', 'warning');
    task.cancel('disconnect');
  });

  return task;
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const SOURCE_TYPES = new Set(['auto', 'forum', 'job', 'product', 'reddit', 'trend', 'demand', 'unknown']);
const OPPORTUNITY_ORIGIN_TYPES = new Set(['system', 'manual']);
const OPPORTUNITY_LABELS = new Set(['pending', 'focus', 'consider', 'later', 'ai_rejected', 'rejected']);
const RADAR_OBJECT_TYPES = new Set(['game', 'product', 'book', 'keyword', 'item']);
const URL_RULE_TYPES = new Set(['include', 'exclude']);
const CLEAN_RULE_TYPES = new Set(['content_root', 'css_selector', 'keyword']);
const MAX_CLEAN_EMPTY_RETRIES = 3;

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

function normalizeOptionalText(value, maxLength = 5000) {
  return String(value || '').trim().slice(0, maxLength);
}

const RADAR_MEANINGLESS_SUGGESTED_NAMES = new Set([
  'account',
  'accounts',
  'item',
  'items',
  'boosting',
  'service',
  'services',
  'marketplace',
  'shop',
  'buy',
  'sell',
  'powerleveling',
  'currency',
  'gold',
  'coins',
  'top up',
  'gift card',
  'game account',
  'game accounts',
]);

function toTitleCaseWords(value) {
  return String(value || '')
    .split(' ')
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function extractSuggestedUniqueNameFromUrlDetailed(urlValue) {
  const value = String(urlValue || '').trim();
  if (!value) return { name: '', reason: 'no_url' };
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    return { name: '', reason: 'url_cannot_generate_suggestion' };
  }

  const path = String(parsed.pathname || '').replace(/\/+$/g, '');
  const segments = path.split('/').filter(Boolean);
  if (!segments.length) {
    return { name: '', reason: 'url_cannot_generate_suggestion' };
  }

  let last = segments[segments.length - 1];
  try {
    last = decodeURIComponent(last);
  } catch (err) {
    // keep original segment
  }
  last = last.replace(/\.(html?|php|aspx)$/i, '');
  last = last.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!last) {
    return { name: '', reason: 'suggested_empty' };
  }
  return { name: toTitleCaseWords(last), reason: '' };
}

function buildRadarAutoNormalizeSuggestion(rawItem) {
  const normalizedUrl = String(rawItem?.normalized_url || '').trim();
  const rawUrl = String(rawItem?.raw_url || '').trim();
  if (!normalizedUrl && !rawUrl) {
    return { suggestedUniqueName: '', skipReason: 'no_url' };
  }

  const normalizedResult = extractSuggestedUniqueNameFromUrlDetailed(normalizedUrl);
  if (normalizedResult.name) {
    const lower = normalizedResult.name.toLowerCase();
    if (RADAR_MEANINGLESS_SUGGESTED_NAMES.has(lower)) {
      return { suggestedUniqueName: normalizedResult.name, skipReason: 'meaningless_name' };
    }
    return { suggestedUniqueName: normalizedResult.name, skipReason: '' };
  }

  const rawResult = extractSuggestedUniqueNameFromUrlDetailed(rawUrl);
  if (rawResult.name) {
    const lower = rawResult.name.toLowerCase();
    if (RADAR_MEANINGLESS_SUGGESTED_NAMES.has(lower)) {
      return { suggestedUniqueName: rawResult.name, skipReason: 'meaningless_name' };
    }
    return { suggestedUniqueName: rawResult.name, skipReason: '' };
  }

  return {
    suggestedUniqueName: '',
    skipReason: normalizedResult.reason === 'no_url' ? rawResult.reason : normalizedResult.reason,
  };
}

function buildRadarAutoNormalizePreview(projectId, options = {}) {
  const scope = String(options.scope || 'valuable').trim().toLowerCase();
  const filters = options.filters && typeof options.filters === 'object' ? options.filters : {};
  const rawItemFilters = scope === 'current_filter'
    ? {
        source_id: filters.source_id,
        page_id: filters.page_id,
        q: filters.q ?? filters.query,
        review_status: filters.review_status ?? filters.reviewStatus ?? 'unread',
        mapped_status: 'unmapped',
      }
    : {
        review_status: 'all',
        review_status_in: ['favorite', 'later'],
        mapped_status: 'unmapped',
      };
  const rawItems = db.listRadarUnmappedRawItemsForAutoNormalize(projectId, rawItemFilters);
  const entities = db.listRadarEntities(projectId);
  const entityMapByNormalizedName = new Map();
  for (const entity of entities) {
    const key = String(entity.unique_name || '').trim().toLowerCase();
    if (key && !entityMapByNormalizedName.has(key)) {
      entityMapByNormalizedName.set(key, entity);
    }
  }

  const previewRows = [];
  const skipReasons = {
    no_url: 0,
    url_cannot_generate_suggestion: 0,
    suggested_empty: 0,
    meaningless_name: 0,
  };
  let existingEntityCount = 0;
  const newNameSet = new Set();
  for (const item of rawItems) {
    const { suggestedUniqueName, skipReason } = buildRadarAutoNormalizeSuggestion(item);
    if (skipReason || !suggestedUniqueName) {
      const key = skipReason || 'suggested_empty';
      skipReasons[key] = Number(skipReasons[key] || 0) + 1;
      previewRows.push({
        raw_item_id: item.id,
        raw_name: item.raw_name || '',
        raw_url: item.raw_url || '',
        suggestedUniqueName: suggestedUniqueName || '',
        actionType: '跳过',
        skipReason: key,
      });
      continue;
    }

    const normalizedName = suggestedUniqueName.toLowerCase();
    const existing = entityMapByNormalizedName.get(normalizedName) || null;
    if (existing) {
      existingEntityCount += 1;
      previewRows.push({
        raw_item_id: item.id,
        raw_name: item.raw_name || '',
        raw_url: item.raw_url || '',
        suggestedUniqueName: existing.unique_name,
        actionType: '归入已有',
        entity_id: existing.id,
      });
      continue;
    }

    newNameSet.add(normalizedName);
    previewRows.push({
      raw_item_id: item.id,
      raw_name: item.raw_name || '',
      raw_url: item.raw_url || '',
      suggestedUniqueName,
      actionType: '新建并归入',
    });
  }

  const applicableRows = previewRows.filter((row) => row.actionType !== '跳过');
  const skippedCount = previewRows.length - applicableRows.length;
  return {
    scope,
    totalUnmapped: rawItems.length,
    applicableCount: applicableRows.length,
    existingEntityCount,
    newEntityCount: newNameSet.size,
    skippedCount,
    skipReasons,
    samples: previewRows.slice(0, 20).map((row) => ({
      raw_name: row.raw_name,
      raw_url: row.raw_url,
      suggestedUniqueName: row.suggestedUniqueName || '',
      actionType: row.actionType,
    })),
    applicableRows,
  };
}

function normalizeRadarSelectorType(value) {
  const selectorType = String(value || 'css').trim().toLowerCase() || 'css';
  if (!['css', 'xpath'].includes(selectorType)) {
    throw new Error('selector_type must be css or xpath');
  }
  return selectorType;
}

function buildRadarExtractRulePayload(input = {}) {
  const selectorTextProvided = Object.prototype.hasOwnProperty.call(input, 'selector_text');
  const selectorTypeProvided = Object.prototype.hasOwnProperty.call(input, 'selector_type');
  const selectorText = normalizeOptionalText(input.selector_text, 2000);
  const itemSelector = normalizeOptionalText(input.item_selector, 2000);
  if ((selectorTextProvided || selectorTypeProvided) && !selectorText) {
    throw new Error('selector_text is required');
  }
  if (!selectorText && !itemSelector) {
    throw new Error('item_selector is required for a legacy radar rule');
  }
  return {
    selector_type: normalizeRadarSelectorType(input.selector_type),
    selector_text: selectorText,
    item_selector: itemSelector,
    name_selector: normalizeOptionalText(input.name_selector, 2000),
    link_selector: normalizeOptionalText(input.link_selector, 2000),
    attr_name: normalizeOptionalText(input.attr_name, 200),
    is_active: input.is_active,
  };
}

const RADAR_PAGE_LIMIT_DEFAULT = 5;
const RADAR_PAGE_LIMIT_MAX = 100;
const RADAR_EXTRACT_TEST_LIMIT_DEFAULT = 3;
const RADAR_PAGE_NAVIGATION_TIMEOUT_MS = 30000;
const RADAR_PAGE_OPEN_TIMEOUT_MS = 45000;
const RADAR_PAGE_BODY_ATTACH_TIMEOUT_MS = 20000;
const RADAR_PAGE_STABILITY_MAX_WAIT_MS = 15000;
const RADAR_PAGE_STABILITY_MIN_WAIT_MS = 3000;
const RADAR_PAGE_STABILITY_POLL_MS = 500;
const RADAR_PAGE_STABILITY_STABLE_MS = 1500;
const RADAR_PAGE_STABILITY_MIN_TEXT_LENGTH = 100;
const RADAR_PAGE_STABILITY_MIN_HTML_LENGTH = 2000;
const PREFLIGHT_AUTODELETE_TIMEOUT_MS = 8 * 60 * 1000;
const RADAR_STRONG_UNAVAILABLE_KEYWORDS = [
  'captcha', 'verify you are human', 'verification required', 'cloudflare', 'access denied',
  'forbidden', 'unauthorized', 'too many requests',
  '验证码', '人机验证', '访问受限', '拒绝访问',
];
const RADAR_WEAK_UNAVAILABLE_KEYWORDS = [
  'login', 'sign in', '登录', '请登录',
];

async function finalizePreflightTask(taskId, options = {}) {
  const task = preflightTasks.get(taskId);
  if (!task) return false;
  if (task.finalizingPromise) {
    await task.finalizingPromise;
    return true;
  }
  const decision = options.decision;
  task.finalizingPromise = (async () => {
    if (task.timeoutTimer) {
      clearTimeout(task.timeoutTimer);
      task.timeoutTimer = null;
    }
    preflightTasks.delete(taskId);
    if (decision && typeof task.resolveDecision === 'function') {
      task.resolveDecision(decision);
    }
    if (task.cleanupDone || typeof task.cleanup !== 'function') {
      return;
    }
    task.cleanupDone = true;
    await task.cleanup();
  })();
  await task.finalizingPromise;
  return true;
}

function normalizeRadarPageNumber(value, fallback, fieldName) {
  const num = Number(value === undefined || value === null || value === '' ? fallback : value);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`${fieldName} must be a positive integer`);
  }
  return num;
}

function normalizeRadarPageLimit(value, fallback = RADAR_PAGE_LIMIT_DEFAULT) {
  const limit = normalizeRadarPageNumber(value, fallback, 'page_limit');
  if (limit > RADAR_PAGE_LIMIT_MAX) {
    throw new Error(`page_limit must be between 1 and ${RADAR_PAGE_LIMIT_MAX}`);
  }
  return limit;
}

function validateRadarUrlTemplate(value, pageStart = 1) {
  const template = String(value || '').trim();
  if (!template) {
    throw new Error('url_template is required when pagination is enabled');
  }
  if (!template.includes('{page}')) {
    throw new Error('url_template must include {page}');
  }
  const sampleUrl = template.replace(/\{page\}/g, String(pageStart));
  normalizeHttpUrl(sampleUrl);
  return template;
}

function normalizeRadarPagePaginationPayload(body = {}, existing = {}) {
  const enabledProvided = Object.prototype.hasOwnProperty.call(body || {}, 'pagination_enabled')
    || Object.prototype.hasOwnProperty.call(body || {}, 'paginationEnabled');
  const enabled = enabledProvided
    ? (body.pagination_enabled || body.paginationEnabled ? 1 : 0)
    : Number(existing.pagination_enabled || 0);
  const pageStart = normalizeRadarPageNumber(
    body.page_start ?? body.pageStart,
    existing.page_start || 1,
    'page_start',
  );
  const pageLimit = normalizeRadarPageLimit(
    body.page_limit ?? body.pageLimit,
    existing.page_limit || RADAR_PAGE_LIMIT_DEFAULT,
  );
  const urlTemplateProvided = Object.prototype.hasOwnProperty.call(body || {}, 'url_template')
    || Object.prototype.hasOwnProperty.call(body || {}, 'urlTemplate');
  const rawTemplate = urlTemplateProvided
    ? String(body.url_template ?? body.urlTemplate ?? '').trim()
    : String(existing.url_template || '');
  const urlTemplate = enabled ? validateRadarUrlTemplate(rawTemplate, pageStart) : rawTemplate;
  return {
    pagination_enabled: enabled,
    url_template: urlTemplate,
    page_start: pageStart,
    page_limit: pageLimit,
  };
}

function buildRadarPageFetchTargets(pageRecord, limitOverride = null) {
  if (Number(pageRecord?.pagination_enabled || 0) !== 1) {
    return [{
      page_number: null,
      url: String(pageRecord?.url || '').trim(),
      is_paginated: false,
    }];
  }
  const pageStart = normalizeRadarPageNumber(pageRecord.page_start, 1, 'page_start');
  const pageLimit = normalizeRadarPageLimit(pageRecord.page_limit, RADAR_PAGE_LIMIT_DEFAULT);
  const effectiveLimit = limitOverride === null || limitOverride === undefined || limitOverride === ''
    ? pageLimit
    : normalizeRadarPageNumber(limitOverride, Math.min(pageLimit, RADAR_EXTRACT_TEST_LIMIT_DEFAULT), 'test_page_limit');
  if (effectiveLimit > pageLimit) {
    throw new Error('test_page_limit must be between 1 and page_limit');
  }
  const template = validateRadarUrlTemplate(pageRecord.url_template, pageStart);
  return Array.from({ length: effectiveLimit }, (_, index) => {
    const pageNumber = pageStart + index;
    return {
      page_number: pageNumber,
      url: template.replace(/\{page\}/g, String(pageNumber)),
      is_paginated: true,
    };
  });
}

function getRadarItemRunKey(item = {}) {
  const normalizedUrl = String(item.normalized_url || '').trim();
  if (normalizedUrl) return `url:${normalizedUrl}`;
  return '';
}

function dedupeRadarItemsForRun(items = []) {
  const seen = new Set();
  const rows = [];
  for (const item of Array.isArray(items) ? items : []) {
    const key = getRadarItemRunKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push({ key, item });
  }
  return rows;
}

function classifyRadarPageUnavailable({ rawHtml = '', bodyText = '', diagnostics = {}, validKeyCount = 0 } = {}) {
  const normalizedBodyText = String(bodyText || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!String(rawHtml || '').trim()) {
    return { unavailable: true, reason: 'empty_content', message: '页面 body 内容为空，无法提取' };
  }
  if (String(diagnostics.selector_error || '').trim()) {
    return { unavailable: true, reason: 'selector_error', message: String(diagnostics.selector_error || '').trim() };
  }
  const strongSignals = RADAR_STRONG_UNAVAILABLE_KEYWORDS
    .filter((keyword) => normalizedBodyText.includes(String(keyword).toLowerCase()));
  const weakSignals = RADAR_WEAK_UNAVAILABLE_KEYWORDS
    .filter((keyword) => normalizedBodyText.includes(String(keyword).toLowerCase()));
  diagnostics.unavailable_signals = {
    strong: strongSignals,
    weak: weakSignals,
  };
  if (validKeyCount === 0 && strongSignals.length > 0) {
    return {
      unavailable: true,
      reason: 'access_or_verification',
      message: `疑似验证码、人机验证或访问受限页：${strongSignals.slice(0, 3).join(', ')}`,
    };
  }
  return { unavailable: false, reason: '', message: '' };
}

function getRadarNoValidItemsMessage(diagnostics = {}) {
  return Number(diagnostics.matched_nodes || 0) > 0
    ? '选择器命中了节点，但没有可用链接 href / normalized_url。'
    : '提取结果为空，可能 selector 无匹配或页面尚未渲染出列表。';
}

function buildRadarPageDiagnosticsSummary(extracted = {}) {
  const diagnostics = extracted.diagnostics || {};
  const pageWait = diagnostics.page_wait || {};
  const snapshot = pageWait.last_snapshot || {};
  const count = Array.isArray(extracted.items) ? extracted.items.length : 0;
  const validKeyCount = Array.isArray(extracted.keyedItems) ? extracted.keyedItems.length : 0;
  return {
    page_wait_status: pageWait.status || '',
    page_wait_waited_ms: Number(pageWait.waited_ms || 0),
    bodyTextLength: Number(snapshot.bodyTextLength || 0),
    bodyHtmlLength: Number(snapshot.bodyHtmlLength || 0),
    matched_nodes: Number(diagnostics.matched_nodes || 0),
    count,
    valid_key_count: validKeyCount,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function classifyRadarPageOpenError(err) {
  const message = String(err?.message || err || '');
  const lower = message.toLowerCase();
  if (err?.code === 'page_closed') {
    return {
      code: 'page_closed',
      message: `页面被关闭或浏览器目标已失效：${message}`,
      retryable: false,
    };
  }
  if (err?.code === 'browser_disconnected') {
    return {
      code: 'browser_disconnected',
      message: `浏览器连接已中断：${message}`,
      retryable: false,
    };
  }
  if (err?.code === 'body_not_attached') {
    return {
      code: 'body_not_attached',
      message: `页面 body 未挂载：${message}`,
      retryable: true,
    };
  }
  if (lower.includes('browser has been closed') || lower.includes('browser closed') || lower.includes('browser disconnected')) {
    return {
      code: 'browser_disconnected',
      message: `浏览器连接已中断：${message}`,
      retryable: false,
    };
  }
  if (lower.includes('target page') || lower.includes('target closed') || lower.includes('page closed')) {
    return {
      code: 'page_closed',
      message: `当前页面被关闭或浏览器目标已失效：${message}`,
      retryable: false,
    };
  }
  if (lower.includes('context') && lower.includes('closed')) {
    return {
      code: 'browser_context_closed',
      message: `浏览器上下文已关闭，无法继续打开页面：${message}`,
      retryable: false,
    };
  }
  if (lower.includes('timeout') || lower.includes('超时')) {
    return {
      code: 'navigation_timeout',
      message: `打开页面超时，站点可能加载过慢或网络不稳定：${message}`,
      retryable: true,
    };
  }
  if (lower.includes('net::') || lower.includes('err_')) {
    return {
      code: 'network_error',
      message: `页面网络加载失败：${message}`,
      retryable: true,
    };
  }
  return {
    code: 'open_failed',
    message: `打开页面失败：${message}`,
    retryable: true,
  };
}

function createRadarPageOpenError(err, attempt, maxAttempts) {
  const classified = classifyRadarPageOpenError(err);
  const wrapped = new Error(`${classified.message}（第 ${attempt}/${maxAttempts} 次尝试）`);
  wrapped.code = classified.code;
  wrapped.retryable = classified.retryable;
  wrapped.cause = err;
  return wrapped;
}

async function openRadarPageWithRetry(browserPage, url, maxAttempts = 2) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (browserPage.isClosed?.()) {
        const err = new Error('Playwright page is closed before navigation');
        err.code = 'page_closed';
        throw err;
      }
      await withTimeout(
        browserPage.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: RADAR_PAGE_NAVIGATION_TIMEOUT_MS,
        }),
        RADAR_PAGE_OPEN_TIMEOUT_MS,
        '打开页面超时',
      );
      try {
        await browserPage.waitForSelector('body', {
          state: 'attached',
          timeout: RADAR_PAGE_BODY_ATTACH_TIMEOUT_MS,
        });
      } catch (err) {
        const bodyMissingError = new Error(`页面结构异常：document.body 在 ${RADAR_PAGE_BODY_ATTACH_TIMEOUT_MS}ms 内未出现`);
        bodyMissingError.code = 'body_not_attached';
        bodyMissingError.cause = err;
        throw bodyMissingError;
      }
      return { attempts: attempt };
    } catch (err) {
      lastError = createRadarPageOpenError(err, attempt, maxAttempts);
      // page_closed means the Playwright Page itself is no longer usable.
      // Do not retry on the same page here; fetchAndExtractRadarPageWithRecovery
      // owns the one-time recovery by creating a fresh page from the same context.
      if (!lastError.retryable || attempt >= maxAttempts || browserPage.isClosed?.()) {
        throw lastError;
      }
      await sleep(1000);
    }
  }
  throw lastError || new Error('打开页面失败');
}

async function readRadarPageContentSnapshot(browserPage) {
  return browserPage.evaluate(() => {
    const body = document.body;
    const bodyText = body?.innerText || '';
    const bodyHtml = body?.innerHTML || '';
    return {
      readyState: document.readyState || '',
      bodyTextLength: bodyText.replace(/\s+/g, ' ').trim().length,
      bodyHtmlLength: bodyHtml.trim().length,
      linkCount: document.querySelectorAll('a[href]').length,
      visibleTextSample: bodyText.replace(/\s+/g, ' ').trim().slice(0, 200),
      timestamp: Date.now(),
    };
  });
}

async function readRadarPageBodyContent(browserPage) {
  try {
    return await browserPage.evaluate(() => ({
      rawHtml: document.body?.innerHTML || '',
      bodyText: document.body?.innerText || '',
    }));
  } catch (err) {
    const wrapped = createRadarPageOpenError(err, 1, 1);
    wrapped.message = `读取页面最终内容失败：${wrapped.message}`;
    throw wrapped;
  }
}

async function waitForRadarPageContentStable(browserPage, options = {}) {
  const maxWaitMs = Number(options.maxWaitMs || RADAR_PAGE_STABILITY_MAX_WAIT_MS);
  const minWaitMs = Number(options.minWaitMs || RADAR_PAGE_STABILITY_MIN_WAIT_MS);
  const pollMs = Number(options.pollMs || RADAR_PAGE_STABILITY_POLL_MS);
  const stableMs = Number(options.stableMs || RADAR_PAGE_STABILITY_STABLE_MS);
  const startedAt = Date.now();
  let lastSignature = '';
  let stableSince = 0;
  let lastSnapshot = null;
  let sampleCount = 0;

  while (Date.now() - startedAt < maxWaitMs) {
    if (browserPage.isClosed?.()) {
      const err = new Error('页面在等待内容稳定时被关闭');
      err.code = 'page_closed';
      throw err;
    }

    let snapshot;
    try {
      snapshot = await readRadarPageContentSnapshot(browserPage);
    } catch (err) {
      const wrapped = createRadarPageOpenError(err, 1, 1);
      wrapped.message = `读取页面内容状态失败：${wrapped.message}`;
      throw wrapped;
    }

    sampleCount += 1;
    lastSnapshot = snapshot;
    const elapsedMs = Date.now() - startedAt;
    const bodyTextLength = Number(snapshot.bodyTextLength || 0);
    const bodyHtmlLength = Number(snapshot.bodyHtmlLength || 0);
    const hasMainContent = bodyTextLength >= RADAR_PAGE_STABILITY_MIN_TEXT_LENGTH
      || (bodyTextLength > 0 && bodyHtmlLength >= RADAR_PAGE_STABILITY_MIN_HTML_LENGTH);
    const signature = [
      snapshot.readyState,
      snapshot.bodyTextLength,
      snapshot.bodyHtmlLength,
    ].join(':');

    if (elapsedMs >= minWaitMs && hasMainContent && signature === lastSignature) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= stableMs) {
        return {
          status: 'stable',
          waited_ms: Date.now() - startedAt,
          min_wait_ms: minWaitMs,
          sample_count: sampleCount,
          last_snapshot: lastSnapshot,
        };
      }
    } else {
      lastSignature = signature;
      stableSince = 0;
    }

    await sleep(pollMs);
  }

  return {
    status: lastSnapshot && (
      lastSnapshot.bodyTextLength >= RADAR_PAGE_STABILITY_MIN_TEXT_LENGTH
        || (lastSnapshot.bodyTextLength > 0 && lastSnapshot.bodyHtmlLength >= RADAR_PAGE_STABILITY_MIN_HTML_LENGTH)
    )
      ? 'max_wait_reached'
      : 'empty_after_wait',
    waited_ms: Date.now() - startedAt,
    min_wait_ms: minWaitMs,
    sample_count: sampleCount,
    last_snapshot: lastSnapshot,
  };
}

function createRadarPageRef(session) {
  const page = session?.page || null;
  return {
    page,
    context: session?.context || page?.context?.() || null,
  };
}

async function recreateRadarBrowserPage(pageRef) {
  const context = pageRef?.context || pageRef?.page?.context?.();
  if (!context) {
    const err = new Error('当前页面已关闭，且没有可用 browser context 可重建页面');
    err.code = 'browser_context_closed';
    throw err;
  }

  try {
    const nextPage = await context.newPage();
    pageRef.page = nextPage;
    pageRef.context = context;
    return nextPage;
  } catch (err) {
    const classified = classifyRadarPageOpenError(err);
    const wrapped = new Error(`当前页面已关闭，尝试新建页面失败：${classified.message}`);
    wrapped.code = classified.code === 'page_closed' ? 'browser_context_closed' : classified.code;
    wrapped.retryable = false;
    wrapped.cause = err;
    throw wrapped;
  }
}

async function fetchAndExtractRadarPageWithRecovery(pageRef, target, rule) {
  try {
    return await fetchAndExtractRadarPage(pageRef.page, target, rule);
  } catch (err) {
    if (err.code !== 'page_closed') {
      throw err;
    }

    const firstErrorMessage = err.message;
    let nextPage;
    try {
      nextPage = await recreateRadarBrowserPage(pageRef);
    } catch (recreateErr) {
      recreateErr.recovery = {
        attempted: true,
        success: false,
        reason: 'page_closed',
        first_error_message: firstErrorMessage,
        recreate_error_message: recreateErr.message,
      };
      throw recreateErr;
    }

    try {
      const result = await fetchAndExtractRadarPage(nextPage, target, rule);
      result.diagnostics.page_recovery = {
        attempted: true,
        success: true,
        reason: 'page_closed',
        first_error_message: firstErrorMessage,
      };
      return result;
    } catch (retryErr) {
      retryErr.message = `当前页面关闭后已新建页面重试同一 URL，但仍失败：${retryErr.message}；首次错误：${firstErrorMessage}`;
      retryErr.code = retryErr.code || 'open_failed';
      retryErr.recovery = {
        attempted: true,
        success: false,
        reason: 'page_closed',
        first_error_message: firstErrorMessage,
        retry_error_message: retryErr.message,
      };
      throw retryErr;
    }
  }
}

async function fetchAndExtractRadarPage(browserPage, target, rule) {
  const openResult = await openRadarPageWithRetry(browserPage, target.url);
  const waitResult = await waitForRadarPageContentStable(browserPage);
  const { rawHtml, bodyText } = await readRadarPageBodyContent(browserPage);
  const diagnostics = {};
  const items = extractRadarItems(rawHtml, target.url, rule, diagnostics);
  diagnostics.page_open = {
    attempts: openResult.attempts,
    wait_until: 'domcontentloaded',
  };
  diagnostics.page_wait = waitResult;
  const keyedItems = dedupeRadarItemsForRun(items);
  const unavailable = classifyRadarPageUnavailable({
    rawHtml,
    bodyText,
    diagnostics,
    validKeyCount: keyedItems.length,
  });
  return {
    rawHtml,
    bodyText,
    diagnostics,
    items,
    keyedItems,
    unavailable,
  };
}

function normalizeRadarObjectType(value, fallback = 'item') {
  const objectType = String(value || '').trim().toLowerCase();
  if (!objectType) return fallback;
  if (!RADAR_OBJECT_TYPES.has(objectType)) {
    throw new Error('invalid object_type');
  }
  return objectType;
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
    risk_points: normalizeOptionalText(body.riskPoints || body.risk_points, 4000),
    next_validation_steps: parseTextList(body.nextValidationSteps || body.next_validation_steps, 20, 300),
    // manual_notes 保存用户自己的备注。
    manual_notes: normalizeOptionalText(body.manualNotes || body.manual_notes, 20000),
    label: 'pending',
    ai_endpoint_index: null,
    ai_base_url_host: '',
    ai_provider: '',
    ai_model: '',
    ai_thinking_type: '',
  };

  opportunity.overall_score = null;
  return opportunity;
}

async function saveOpportunityWithVector(opportunity, options = {}) {
  const {
    allowMerge = true,
    blacklistPost = null,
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
      db.getAllOpportunityVectors(opportunity.score_version, opportunity.demand_brief?.grade),
      config.SIMILARITY_THRESHOLD,
    );
  } catch (err) {
    log?.(`机会向量处理失败，将按新机会入库：${err.message}`);
  }

  if (blacklistPost && matchBlacklistAfterBrief(blacklistPost, vector)) return { blacklisted: true };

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

function resolveSourceType(source, pageUrl = '') {
  const configured = normalizeSourceType(source?.source_type || 'auto');
  return configured === 'auto' ? inferSourceType(pageUrl || source.url) : configured;
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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
    crawlError: result?.crawlError,
    httpStatus: result?.httpStatus,
    pageUrl: result?.pageUrl,
  };
}

function getActiveSources() {
  return db.getSources().filter((source) => source.is_active !== 0 && Number(source.site_is_active ?? 1) !== 0);
}

function isRunnableEntry(source, crawlPage) {
  return Number(source?.site_is_active ?? 0) !== 0
    && Number(source?.is_active ?? 0) !== 0
    && Number(crawlPage?.is_active ?? 0) !== 0;
}

function getEnabledPagesForSource(sourceId) {
  return db.listEnabledPagesBySourceId(sourceId);
}

function buildPageRunEntriesForProfile(source, options = {}) {
  const includeInactive = Boolean(options.includeInactive);
  const siteActive = Number(source?.site_is_active ?? 1) !== 0;
  const profileActive = Number(source?.is_active ?? 0) !== 0;
  if (!includeInactive && (!siteActive || !profileActive)) {
    return [];
  }
  const pages = includeInactive ? db.listPagesBySourceId(source.id) : getEnabledPagesForSource(source.id);
  const preferredPageId = pages.find((page) => Number(page?.is_primary || 0) !== 0)?.id || pages[0]?.id || null;
  return pages
    .filter((page) => includeInactive || Number(page.is_active) !== 0)
    .map((crawlPage) => ({
      source,
      page: crawlPage,
      allowsBacklogFallback: !includeInactive && preferredPageId !== null && Number(crawlPage.id) === Number(preferredPageId),
    }));
}

function getAllActivePageEntries() {
  return getActiveSources().flatMap((source) => buildPageRunEntriesForProfile(source));
}

function usesBusiness(source) {
  return ['business', 'mixed'].includes(source.analysis_type);
}

function getDueForAnalysis(source, limit, delay, pageId) {
  return usesBusiness(source) ? businessStore.due(source, limit, delay, { pageId })
    : db.getDueObservedUrls(source.id, limit, delay, pageId);
}

function getFallbackDueObservedUrls(source, limit) {
  const safeLimit = Math.max(0, Number(limit) || 0);
  if (safeLimit === 0) return [];
  const observationDelayHours = normalizeObservationDelayHours(source?.observation_delay_hours, 24);
  const activePageIds = getEnabledPagesForSource(source.id).map((page) => Number(page.id)).filter((id) => Number.isInteger(id) && id > 0);
  return usesBusiness(source) ? businessStore.due(source, safeLimit, observationDelayHours, { outside: activePageIds })
    : db.getDueObservedUrlsOutsidePageIds(source.id, safeLimit, observationDelayHours, activePageIds);
}

async function discoverSourcePosts(source, crawlPage, page, res, task) {
  task?.throwIfCanceled();
  const articleLimit = Math.max(0, Number(source.max_pages ?? 3) || 0);
  const observationDelayHours = normalizeObservationDelayHours(source.observation_delay_hours, 24);
  const discoverLimit = normalizeDiscoverPageLimit(source.discover_page_limit, 1);
  const listPageLimit = 1;
  const stats = {
    sourceId: source.id,
    pageId: crawlPage?.id || null,
    pageUrl: crawlPage?.url || source.url,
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
    blacklistBlocked: 0,
    skipped: 0,
  };

  if (discoverLimit === 0) {
    sendLog(res, `采集源"${source.name}"发现帖子上限为0，跳过发现帖子`);
    return stats;
  }

  sendLog(res, `第一步：发现帖子，从种子页提取帖子URL并加入观察池（复查时间：${observationDelayHours}小时后）`);
  const listResult = await crawlListPages(page, crawlPage?.url || source.url, listPageLimit, res, task);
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
  const observedResult = db.addObservedUrls(source.id, discoveredUrls, crawlPage?.id || null);
  stats.candidateUrls = candidateUrls.length;
  stats.discovered = discoveredUrls.length;
  stats.observedAdded = observedResult.added;
  stats.observedExisting = existingObservedCount + observedResult.existing;
  sendLog(res, `发现可新增观察帖子${stats.candidateUrls}个，本次按发现帖子上限取${stats.discovered}个，新增观察${stats.observedAdded}个，已在观察池${stats.observedExisting}个`);
  const addedUrls = Array.isArray(observedResult.addedUrls) ? observedResult.addedUrls : [];
  if (addedUrls.length > 0) {
    sendLog(res, `本次新增观察 URL：${addedUrls.join(' · ')}`);
  }

  db.updateSourceDiscoveryTime(source.id);

  return stats;
}

function createPreflightTask(options = {}) {
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let resolveDecision;
  const promise = new Promise((resolve) => {
    resolveDecision = resolve;
  });
  const taskRecord = {
    id,
    createdAt: Date.now(),
    resolveDecision,
    cleanup: typeof options.cleanup === 'function' ? options.cleanup : null,
    autoDelete: Boolean(options.autoDelete),
    cleanupDone: false,
    finalizingPromise: null,
    timeoutTimer: null,
  };
  preflightTasks.set(id, taskRecord);
  const timeoutMs = Number(options.timeoutMs || 0);
  if (taskRecord.autoDelete && timeoutMs > 0) {
    taskRecord.timeoutTimer = setTimeout(() => {
      finalizePreflightTask(id, { decision: 'cancel' })
        .catch((err) => console.error('[Preflight] 自动清理失败:', err));
    }, timeoutMs);
  }
  return { id, promise, resolveDecision };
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
  const dueItems = getDueForAnalysis(source, 1, observationDelayHours);
  return dueItems[0]?.url || null;
}

async function runPreflight(session, entries, res, task) {
  task?.throwIfCanceled();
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
    task?.cancel('manual');
    throw new TaskCanceledError();
  }
  sendLog(res, '人工确认完成，继续执行采集任务');
}

function buildRadarRunPreflightEntries(sources = [], pages = []) {
  return sources
    .map((source) => {
      const sourceId = Number(source.id);
      const fallbackPage = pages.find((page) => Number(page.source_id) === sourceId);
      const rawUrl = String(source.base_url || fallbackPage?.url || '').trim();
      if (!rawUrl) return null;
      return {
        sourceId,
        sourceName: source.name,
        mode: 'radar',
        url: rawUrl,
      };
    })
    .filter(Boolean);
}

async function analyzeDueSourcePosts(source, crawlPage, page, res, task, analyzeLimitOverride = null, options = {}) {
  const { endpoint, briefEndpoint } = getPostAnalysisEndpoints();
  if (!endpoint) throw new Error(`${usesBusiness(source) ? '分析' : '信号提取'}端点不可用，请检查设置页的 AI 勾选或 SIGNAL_AI_ENDPOINT_ID`);
  task?.throwIfCanceled();
  const sourceType = resolveSourceType(source, crawlPage?.url || source.url);
  const hardRejectRules = db.getActiveHardRejectRules();
  const articleLimit = analyzeLimitOverride === null || analyzeLimitOverride === undefined
    ? Math.max(0, Number(source.max_pages ?? 3) || 0)
    : Math.max(0, Math.floor(Number(analyzeLimitOverride) || 0));
  const observationDelayHours = normalizeObservationDelayHours(source.observation_delay_hours, 24);
  const stats = {
    sourceId: source.id,
    pageId: crawlPage?.id || null,
    pageUrl: crawlPage?.url || source.url,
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
    blacklistBlocked: 0,
    skipped: 0,
    failed: 0,
  };

  if (articleLimit === 0) {
    sendLog(res, `采集源"${source.name}"分析帖子上限为0，跳过分析到期帖子`);
    return stats;
  }

  sendLog(res, `第二步：分析到期帖子，从观察池取出已达到复查时间的帖子`);
  const dueItems = getDueForAnalysis(source, articleLimit, observationDelayHours, crawlPage?.id || null);
  const backlogLimit = Math.max(0, articleLimit - dueItems.length);
  const backlogDueItems = options.includeBacklogFallback ? getFallbackDueObservedUrls(source, backlogLimit) : [];
  const selectedDueItems = [...dueItems, ...backlogDueItems];
  const newUrls = selectedDueItems.map((item) => item.url);
  stats.dueUrls = newUrls.length;
  stats.newUrls = newUrls.length;
  stats.queuedUrls = newUrls.length;
  if (backlogDueItems.length > 0) {
    sendLog(res, `补入历史观察池到期帖子${backlogDueItems.length}个（来自停用或旧入口页）`);
  }
  sendLog(res, `到期帖子${stats.dueUrls}个，本次按分析帖子上限处理${stats.queuedUrls}个`);

  if (stats.queuedUrls === 0) {
    sendLog(res, '没有到期帖子，跳过分析');
    return stats;
  }


  for (let i = 0; i < newUrls.length; i += 1) {
    task?.throwIfCanceled();
    const url = newUrls[i];
    const trace = task.crawlTrace.post();
    const started = performance.now();
    let post, postRecord, existingPost, opened = false;
    let outcome = { status: 'failed' };
    const open = () => {
      if (opened) return;
      opened = true;
      trace.open({ id: (postRecord || existingPost)?.id, title: post?.title || existingPost?.title, source: source.name, url });
    };
    const capture = (err, reason, retry, status) => {
      open();
      const summary = failureSummary(status >= 400 ? { status } : err, null, reason);
      trace.log(`抓取正文 · ${ms(started)} · 0 字 · ${summary} · 模型/端点：不适用 · 可重试：${retry}`, 'error');
    };
    try {
      const item = selectedDueItems[i];
      let fetchPromise;
      const loadPost = () => fetchPromise ??= withTimeout(crawlPostPage(page, url), 45000, '打开文章页超时');
      if (usesBusiness(source) && item.business_due) {
        const business = await businessIntake({ source, url, endpoint, signal: task.abortController.signal, loadPost });
        stats.business ??= { completed: 0, failed: 0, projects: 0 };
        if (business.status === 'completed') {
          stats.business.completed++;
          stats.business.projects += business.projects;
        } else if (business.status === 'failed') {
          stats.business.failed++;
          stats.failed++;
        }
        open();
        trace.log(`商业提取 · ${business.status} · 记录 #${business.id ?? '-'} · 项目 ${business.projects ?? 0}`,
          business.status === 'failed' ? 'error' : 'info');
        outcome = { status: `business_${business.status}` };
      }
      if (usesBusiness(source) && !item.demand_due) {
        if (outcome.status === 'business_completed') stats.processed++;
        else stats.skipped++;
        continue;
      }
      db.markObservedUrlAnalyzeAttempt(url);
      existingPost = db.getPostByUrl(url);
      if (existingPost && (!['pending', 'failed_retryable'].includes(existingPost.analysis_status) || db.hasSignalExtraction(existingPost.id))) {
        db.markUrlsSeen([url], source.id, crawlPage?.id || null);
        db.markSeenUrlPost(url, existingPost.id);
        db.markObservedUrlDone(url);
        stats.skipped += 1;
        open();
        trace.log(`抓取正文 · ${ms(started)} · 跳过，已有入库或提取记录`);
        outcome = { status: 'already_attempted' };
        continue;
      }

      try {
        post = await loadPost();
        task?.throwIfCanceled();
      } catch (err) {
        task?.throwIfCanceled();
        stats.failed++;
        stats.skipped += 1;
        db.markObservedUrlRetry(url, err.message);
        capture(err, '文章页采集失败', '是（保留在观察池）');
        continue;
      }

      if (!post.rawContent) {
        stats.failed++;
        stats.skipped += 1;
        db.markObservedUrlRetry(url, '内容为空');
        capture(post.crawlError, '正文为空', '是（保留在观察池）', post.httpStatus);
        continue;
      }

      const fetchTime = ms(started);
      const cleanStarted = performance.now();
      const content = preprocess(post.rawContent, source.id, config.MAX_CONTENT_CHARS);
      const cleanTime = ms(cleanStarted);
      const logFetch = () => trace.log(`抓取正文 · ${fetchTime} · 原始 HTML ${post.rawContent.length} 字符${post.httpStatus >= 400 ? ` · ${failureSummary({ status: post.httpStatus })} · 继续处理已取得正文` : ''}`, post.httpStatus >= 400 ? 'warning' : 'info');
      if (!content) {
        stats.failed++;
        stats.skipped += 1;
        const result = db.markObservedUrlCleanEmpty(
          url,
          `清洗后内容为空（第${MAX_CLEAN_EMPTY_RETRIES}次后自动终止）`,
          MAX_CLEAN_EMPTY_RETRIES,
        );
        open();
        logFetch();
        trace.log(`清洗正文 · ${cleanTime} · 0 字 · 内容为空（第 ${result.attempts}/${MAX_CLEAN_EMPTY_RETRIES} 次） · 模型/端点：不适用 · 可重试：${result.terminated ? '否（已达上限）' : '是（保留在观察池）'}`, 'error');
        continue;
      }

      postRecord = existingPost || db.addPost(source.id, url, post.title, 0, 'pending', false);
      open();
      logFetch();
      trace.log(`清洗正文 · ${cleanTime} · 送入信号提取的 HTML ${content.length} 字符`);
      const result = await intakeSinglePost({ post: postRecord, content, endpoint, briefEndpoint, rules: hardRejectRules,
        sourceType, task, log: trace.log, trace });
      db.markUrlsSeen([url], source.id, crawlPage?.id || null);
      db.markSeenUrlPost(url, postRecord.id);
      db.markObservedUrlDone(url);
      if (['extraction_failed', 'brief_unavailable', 'failed'].includes(result.status)) stats.failed++;
      if (['already_attempted', 'extraction_failed'].includes(result.status)) stats.skipped++;
      else stats.processed++;
      if (result.status === 'blacklisted') stats.blacklistBlocked++;
      if (result.keywords?.length) stats.hardRejected++;
      if (result.status === 'accepted') {
        stats.valuable++;
        stats.created++;
        stats.opportunities++;
        const referenceStarted = performance.now();
        try {
          result.references = getSimilarDemandReferences([result.opportunityId]).get(result.opportunityId)?.post_count ?? 0;
          trace.log(`相似需求参考 · ${ms(referenceStarted)} · ${result.references} 条`);
        } catch (err) {
          trace.log(`相似需求参考 · ${ms(referenceStarted)} · ${failureSummary(err, null, '参考数读取失败')} · 模型/端点：不适用 · 可重试：本轮不重试`, 'warning');
        }
      }
      outcome = result;
    } catch (err) {
      const canceled = task.abortController.signal.aborted;
      if (canceled) outcome = { status: 'canceled' };
      open();
      trace.log(`帖子处理 · ${ms(started)} · ${failureSummary(err, null, '处理流程异常')} · 模型/端点：不适用 · 可重试：本轮不重试`, canceled ? 'warning' : 'error');
      throw err;
    } finally {
      open();
      trace.finish(outcome.status, { ...outcome, digestAdded: trace.digestAdded });
    }
  }
  return stats;
}

async function processSource(source, crawlPage, page, res, task, analyzeLimitOverride = null) {
  task?.throwIfCanceled();
  const discoverStats = await discoverSourcePosts(source, crawlPage, page, res, task);
  task?.throwIfCanceled();
  const analyzeStats = await analyzeDueSourcePosts(source, crawlPage, page, res, task, analyzeLimitOverride);

  return {
    sourceId: source.id,
    pageId: crawlPage?.id || null,
    mode: 'combined',
    discover: discoverStats,
    analyze: analyzeStats,
  };
}

function buildPreflightEntries(runEntries = [], mode = 'discover') {
  const entriesByProfileId = new Map();
  for (const entry of runEntries) {
    const profileId = Number(entry?.source?.id || 0);
    if (!profileId) continue;
    if (!entriesByProfileId.has(profileId)) {
      entriesByProfileId.set(profileId, []);
    }
    entriesByProfileId.get(profileId).push(entry);
  }

  return Array.from(entriesByProfileId.values()).map((profileEntries) => {
    const source = profileEntries[0]?.source;
    if (!source) return null;

    if (mode === 'analyze') {
      if (Number(source.max_pages ?? 3) <= 0) return null;
      for (const entry of profileEntries) {
        const page = entry.page;
        const dueUrl = getDueForAnalysis(
          source,
          1,
          normalizeObservationDelayHours(source.observation_delay_hours, 24),
          page?.id || null,
        )[0]?.url || null;
        const fallbackDueUrl = entry.allowsBacklogFallback
          ? getFallbackDueObservedUrls(source, 1)[0]?.url || null
          : null;
        const preflightUrl = dueUrl || fallbackDueUrl;
        if (!preflightUrl) continue;
        return {
          sourceId: source.id,
          sourceName: source.name,
          pageId: page?.id || null,
          pageName: page?.name || '',
          mode,
          url: preflightUrl,
        };
      }
      return null;
    }

    const representative = profileEntries.find((entry) => Number(entry?.page?.is_primary || 0) !== 0)
      || profileEntries[0]
      || null;
    if (!representative?.page?.url && !source.url) return null;
    return {
      sourceId: source.id,
      sourceName: source.name,
      pageId: representative?.page?.id || null,
      pageName: representative?.page?.name || '',
      mode,
      url: representative?.page?.url || source.url,
    };
  }).filter(Boolean);
}

async function runEntriesDiscover(runEntries, sessionPage, res, task, allStats) {
  for (const entry of runEntries) {
    task.throwIfCanceled();
    sendLog(res, `开始发现帖子：${entry.source.name} / ${entry.page.name}`);
    const stats = await discoverSourcePosts(entry.source, entry.page, sessionPage, res, task);
    allStats.push(stats);
  }
  return allStats;
}

async function runEntriesAnalyze(runEntries, sessionPage, res, task, allStats) {
  const remainingByProfileId = new Map();
  for (const entry of runEntries) {
    const profileId = Number(entry.source.id);
    if (!remainingByProfileId.has(profileId)) {
      remainingByProfileId.set(profileId, Math.max(0, Math.floor(Number(entry.source.max_pages ?? 3) || 0)));
    }
  }
  for (const entry of runEntries) {
    task.throwIfCanceled();
    const profileId = Number(entry.source.id);
    const remaining = remainingByProfileId.get(profileId) ?? 0;
    if (remaining <= 0) {
      sendLog(res, `跳过分析：${entry.source.name} / ${entry.page.name}，规则组总分析上限已用完`);
      allStats.push({
        sourceId: entry.source.id,
        pageId: entry.page.id,
        pageUrl: entry.page.url,
        mode: 'analyze',
        sourceType: resolveSourceType(entry.source, entry.page.url),
        articleLimit: 0,
        analyzeLimit: 0,
        maxPages: 0,
        dueUrls: 0,
        newUrls: 0,
        queuedUrls: 0,
        processed: 0,
        valuable: 0,
        merged: 0,
        created: 0,
        opportunities: 0,
        hardRejected: 0,
        blacklistBlocked: 0,
        skipped: 0,
      });
      continue;
    }
    sendLog(res, `开始分析到期帖子：${entry.source.name} / ${entry.page.name}（规则组剩余额度 ${remaining}）`);
    const stats = await analyzeDueSourcePosts(
      entry.source,
      entry.page,
      sessionPage,
      res,
      task,
      remaining,
      { includeBacklogFallback: Boolean(entry.allowsBacklogFallback) },
    );
    remainingByProfileId.set(profileId, Math.max(0, remaining - Number(stats.queuedUrls || 0)));
    allStats.push(stats);
  }
  return allStats;
}

function finishSignalExtractionRun(task) {
  if (task.signalExtractionRun) {
    const { id, failed } = task.signalExtractionRun;
    db.finishSignalExtractionRun(id, failed);
    task.signalExtractionRun = null;
  }
}

async function runCombinedEntries(runEntries, page, res, task, allStats) {
  const remainingByProfileId = new Map();
  for (const entry of runEntries) {
    task.throwIfCanceled();
    sendLog(res, `开始采集：${entry.source.name} / ${entry.page.name}`);
    const profileId = Number(entry.source.id);
    const remaining = remainingByProfileId.get(profileId) ?? Math.max(0, Math.floor(Number(entry.source.max_pages ?? 3) || 0));
    const stats = await processSource(entry.source, entry.page, page, res, task, remaining);
    remainingByProfileId.set(profileId, Math.max(0, remaining - Number(stats.analyze?.queuedUrls || 0)));
    allStats.push(stats);
  }
}

let activeCrawlTask;

async function executeCrawlEntries(req, res, runEntries, mode) {
  if (!crawlCompletion.start()) return res.status(409).send('已有采集任务或电源命令正在运行。');
  const startedAt = Date.now();
  const task = setupSse(req, res);
  activeCrawlTask = { id: randomUUID(), task };
  task.crawlTrace = createCrawlTrace((event) => deliverLog(res, event), startedAt, { runId: activeCrawlTask.id.slice(0, 8), secrets: logSecrets() });
  sendSse(res, { type: 'started', taskId: activeCrawlTask.id });
  const stats = { sources: [] };
  let session;
  const unbind = bindSessionCancel(task, () => session);
  const startExtraction = () => {
    if (runEntries.some(({ source }) => source.analysis_type !== 'business')) {
      task.signalExtractionRun = { id: db.startSignalExtractionRun(), failed: 0 };
    }
  };
  try {
    if (!runEntries.length) {
      sendLog(res, '没有可执行的入口页，跳过任务');
    } else {
      session = await launchBrowserSession();
      sendLog(res, '已连接Chrome');
      await runPreflight(session, buildPreflightEntries(runEntries, mode), res, task);
      if (mode === 'combined') {
        startExtraction();
        await runCombinedEntries(runEntries, session.page, res, task, stats.sources);
      } else if (mode === 'analyze') {
        startExtraction();
        await runEntriesAnalyze(runEntries, session.page, res, task, stats.sources);
      } else {
        await runEntriesDiscover(runEntries, session.page, res, task, stats.sources);
        if (mode === 'cycle') {
          const dueEntries = buildPreflightEntries(runEntries, 'analyze');
          if (dueEntries.length) {
            sendLog(res, '发现阶段完成，开始分析到期帖子');
            await runPreflight(session, dueEntries, res, task);
            startExtraction();
            await runEntriesAnalyze(runEntries, session.page, res, task, stats.sources);
          } else {
            sendLog(res, '发现阶段完成，当前没有到期待分析内容');
          }
        }
      }
    }
  } catch (err) {
    if (task.cancelReason === 'manual') {
      sendLog(res, '任务已取消');
    } else {
      stats.error = task.cancelReason === 'disconnect' ? '采集连接中断' : failureSummary(err, null, '采集流程异常');
      sendLog(res, `${crawlModeNames[mode]}失败 · ${Date.now() - startedAt} ms · ${failureSummary(err, null, '采集流程异常')} · 模型/端点：不适用 · 可重试：本轮不重试`, 'error');
    }
  } finally {
    unbind();
    try {
      finishSignalExtractionRun(task);
    } catch (err) {
      stats.error ??= failureSummary(err);
      sendLog(res, `保存信号提取汇总失败 · ${failureSummary(err)} · ${Date.now() - startedAt} ms · 模型/端点：不适用 · 可重试：本轮不重试`, 'error');
    }
    if (session) await closeBrowserSession(session).catch((err) => {
      stats.error ??= failureSummary(err);
      sendLog(res, `关闭采集会话失败 · ${failureSummary(err)} · ${Date.now() - startedAt} ms · 模型/端点：不适用 · 可重试：本轮不重试`, 'error');
    });
    activeCrawlTask = null;
    stats.canceled = task.cancelReason === 'manual';
    if (!stats.canceled && (task.cancelReason === 'disconnect' || res.destroyed)) {
      stats.error ??= '采集连接中断';
    }
    const summary = summarizeCrawl(mode, stats, startedAt);
    const completion = crawlCompletion.finish(summary, isLocalPowerRequest(req));
    task.crawlTrace.summary();
    sendSse(res, { type: 'done', stats, summary, completion });
    res.end();
  }
}

app.post('/api/crawl/tasks/:id/cancel', (req, res) => {
  if (req.get('X-Crawl-Power') !== 'local') return res.sendStatus(403);
  if (activeCrawlTask?.id !== req.params.id) return res.status(409).json({ error: '采集任务已结束。' });
  activeCrawlTask.task.cancel('manual');
  res.json({ ok: true });
});

app.get('/business.js', (req, res) => res.sendFile(path.join(__dirname, 'views', 'business.js')));

app.get('/crawl-notifications-sw.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'crawl-notifications-sw.js'));
});

app.get('/api/crawl/completion', (req, res) => res.json(crawlCompletion.snapshot()));

app.put('/api/crawl/completion', (req, res) => {
  if (!isLocalPowerRequest(req)) return res.status(403).json({ error: '请在本机采集管理页设置完成后动作。' });
  if (!validAction(req.body.action)) return badRequest(res, '无效的完成后动作');
  res.json(crawlCompletion.setAction(req.body.action));
});

app.post('/api/crawl/completion/:id/cancel', (req, res) => {
  if (!isLocalPowerRequest(req)) return res.status(403).json({ error: '请在本机取消电源动作。' });
  if (!crawlCompletion.cancel(req.params.id)) return res.status(409).json({ error: '该倒计时已结束或已取消。' });
  res.json(crawlCompletion.snapshot());
});

app.get(['/', /^\/opportunities\/[1-9]\d*\/?$/, /^\/business\/projects\/[1-9]\d*\/?$/], (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

app.get('/api/signal-extractions/latest', (req, res) => res.json(db.getLatestSignalExtractionRun()));

app.get('/api/crawl-sites/tree', (req, res) => {
  res.json(db.getCrawlSitesTree());
});

app.get('/api/crawl-sites', (req, res) => {
  res.json(db.listCrawlSites());
});

app.post('/api/crawl-sites', (req, res) => {
  try {
    const site = db.createCrawlSite({
      name: requireString(req.body.name, 'name', 200),
      base_url: normalizeOptionalText(req.body.base_url ?? req.body.baseUrl, 2000),
    });
    res.json({ ok: true, site });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.put('/api/crawl-sites/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid site id');
  const site = db.updateCrawlSite(id, {
    name: req.body.name,
    base_url: req.body.base_url ?? req.body.baseUrl,
    is_active: req.body.is_active ?? req.body.isActive,
  });
  if (!site) return res.status(404).json({ error: 'site_not_found' });
  res.json({ ok: true, site });
});

app.delete('/api/crawl-sites/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid site id');
  const site = db.getCrawlSiteById(id);
  if (!site) return res.status(404).json({ error: 'site_not_found' });
  res.json({ ok: true, result: db.deleteCrawlSite(id) });
});

app.get('/api/sources', (req, res) => {
  res.json(db.getSources());
});

app.get('/api/radar/projects', (req, res) => {
  res.json(db.listRadarProjects());
});

app.post('/api/radar/projects', (req, res) => {
  try {
    const project = db.createRadarProject({
      name: requireString(req.body.name, 'name', 200),
      description: normalizeOptionalText(req.body.description, 5000),
      object_type: normalizeRadarObjectType(req.body.object_type, 'item'),
    });
    res.json({ ok: true, project });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.get('/api/radar/projects/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(id);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }
  res.json(project);
});

app.put('/api/radar/projects/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const hasAnyField = ['name', 'description', 'object_type', 'is_active']
    .some((key) => Object.prototype.hasOwnProperty.call(req.body || {}, key));
  if (!hasAnyField) {
    return badRequest(res, 'no updatable fields provided');
  }

  const payload = {};
  try {
    if (Object.prototype.hasOwnProperty.call(req.body, 'name')) {
      payload.name = requireString(req.body.name, 'name', 200);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'description')) {
      payload.description = normalizeOptionalText(req.body.description, 5000);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'object_type')) {
      payload.object_type = normalizeRadarObjectType(req.body.object_type, 'item');
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'is_active')) {
      payload.is_active = req.body.is_active;
    }
  } catch (err) {
    return badRequest(res, err.message);
  }

  try {
    const project = db.updateRadarProject(id, payload);
    if (!project) {
      return res.status(404).json({ error: 'radar_project_not_found' });
    }
    res.json({ ok: true, project });
  } catch (err) {
    if (err.message === 'invalid radar project id' || err.message === 'radar project name is required') {
      return badRequest(res, err.message);
    }
    throw err;
  }
});

app.delete('/api/radar/projects/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(id);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  const result = db.softDeleteRadarProject(id);
  res.json({ ok: true, result });
});

app.delete('/api/radar/projects/:projectId/collected-data', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }
  if (!req.body || req.body.confirm !== true) {
    return badRequest(res, 'confirm is required');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  try {
    const result = db.clearRadarProjectCollectedData(projectId);
    res.json({ ok: true, result });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.get('/api/radar/projects/:projectId/sources', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  res.json(db.listRadarSources(projectId));
});

app.post('/api/radar/projects/:projectId/sources', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  try {
    const source = db.createRadarSource({
      project_id: projectId,
      name: requireString(req.body.name, 'name', 200),
      base_url: normalizeOptionalText(req.body.base_url ?? req.body.baseUrl, 2000),
      source_type: normalizeOptionalText(req.body.source_type ?? req.body.sourceType, 100) || 'website',
      is_active: req.body.is_active,
    });
    res.json({ ok: true, source });
  } catch (err) {
    if (err.message === 'radar project not found') {
      return res.status(404).json({ error: 'radar_project_not_found' });
    }
    badRequest(res, err.message);
  }
});

app.put('/api/radar/sources/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar source id');
  }

  const hasAnyField = ['name', 'base_url', 'baseUrl', 'source_type', 'sourceType', 'is_active']
    .some((key) => Object.prototype.hasOwnProperty.call(req.body || {}, key));
  if (!hasAnyField) {
    return badRequest(res, 'no updatable fields provided');
  }

  const payload = {};
  if (Object.prototype.hasOwnProperty.call(req.body, 'name')) {
    payload.name = requireString(req.body.name, 'name', 200);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'base_url') || Object.prototype.hasOwnProperty.call(req.body, 'baseUrl')) {
    payload.base_url = normalizeOptionalText(req.body.base_url ?? req.body.baseUrl, 2000);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'source_type') || Object.prototype.hasOwnProperty.call(req.body, 'sourceType')) {
    payload.source_type = normalizeOptionalText(req.body.source_type ?? req.body.sourceType, 100) || 'website';
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'is_active')) {
    payload.is_active = req.body.is_active;
  }

  try {
    const source = db.updateRadarSource(id, payload);
    if (!source) {
      return res.status(404).json({ error: 'radar_source_not_found' });
    }
    res.json({ ok: true, source });
  } catch (err) {
    if (err.message === 'radar source not found') {
      return res.status(404).json({ error: 'radar_source_not_found' });
    }
    badRequest(res, err.message);
  }
});

app.delete('/api/radar/sources/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar source id');
  }

  try {
    const result = db.softDeleteRadarSource(id);
    if (!result.ok) {
      return res.status(404).json({ error: 'radar_source_not_found' });
    }
    res.json({ ok: true, result });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.get('/api/radar/projects/:projectId/pages', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  res.json(db.listRadarPages(projectId));
});

app.post('/api/radar/projects/:projectId/pages', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  try {
    const pagination = normalizeRadarPagePaginationPayload(req.body, {});
    const page = db.createRadarPage({
      project_id: projectId,
      source_id: req.body.source_id,
      name: requireString(req.body.name, 'name', 200),
      url: normalizeHttpUrl(req.body.url),
      page_type: normalizeOptionalText(req.body.page_type, 50) || 'list',
      is_active: req.body.is_active,
      ...pagination,
    });
    res.json({ ok: true, page });
  } catch (err) {
    if (err.message === 'radar source not found') {
      return res.status(404).json({ error: 'radar_source_not_found' });
    }
    badRequest(res, err.message);
  }
});

app.put('/api/radar/pages/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar page id');
  }

  const hasAnyField = ['source_id', 'sourceId', 'name', 'url', 'page_type', 'pageType', 'is_active', 'pagination_enabled', 'paginationEnabled', 'url_template', 'urlTemplate', 'page_start', 'pageStart', 'page_limit', 'pageLimit']
    .some((key) => Object.prototype.hasOwnProperty.call(req.body || {}, key));
  if (!hasAnyField) {
    return badRequest(res, 'no updatable fields provided');
  }

  const payload = {};
  if (Object.prototype.hasOwnProperty.call(req.body, 'source_id') || Object.prototype.hasOwnProperty.call(req.body, 'sourceId')) {
    payload.source_id = req.body.source_id ?? req.body.sourceId;
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'name')) {
    payload.name = requireString(req.body.name, 'name', 200);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'url')) {
    payload.url = normalizeHttpUrl(req.body.url);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'page_type') || Object.prototype.hasOwnProperty.call(req.body, 'pageType')) {
    payload.page_type = normalizeOptionalText(req.body.page_type ?? req.body.pageType, 50) || 'list';
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'is_active')) {
    payload.is_active = req.body.is_active;
  }

  try {
    const existingPage = db.getRadarPageById(id);
    if (!existingPage) {
      return res.status(404).json({ error: 'radar_page_not_found' });
    }
    Object.assign(payload, normalizeRadarPagePaginationPayload(req.body, existingPage));
    const page = db.updateRadarPage(id, payload);
    if (!page) {
      return res.status(404).json({ error: 'radar_page_not_found' });
    }
    res.json({ ok: true, page });
  } catch (err) {
    if (err.message === 'radar source not found') {
      return res.status(404).json({ error: 'radar_source_not_found' });
    }
    badRequest(res, err.message);
  }
});

app.delete('/api/radar/pages/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar page id');
  }

  try {
    const result = db.softDeleteRadarPage(id);
    if (!result.ok) {
      return res.status(404).json({ error: 'radar_page_not_found' });
    }
    res.json({ ok: true, result });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.get('/api/radar/pages/:pageId/extract-rules', (req, res) => {
  const pageId = Number(req.params.pageId);
  if (!Number.isInteger(pageId) || pageId <= 0) {
    return badRequest(res, 'invalid radar page id');
  }

  try {
    res.json(db.listRadarExtractRules(pageId));
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/radar/pages/:pageId/extract-rules', (req, res) => {
  const pageId = Number(req.params.pageId);
  if (!Number.isInteger(pageId) || pageId <= 0) {
    return badRequest(res, 'invalid radar page id');
  }

  try {
    const payload = buildRadarExtractRulePayload(req.body);
    const rule = db.createRadarExtractRule({
      ...payload,
      page_id: pageId,
      project_id: req.body.project_id,
    });
    res.json({ ok: true, rule });
  } catch (err) {
    if (err.message === 'radar page not found') {
      return res.status(404).json({ error: 'radar_page_not_found' });
    }
    badRequest(res, err.message);
  }
});

/*
  设计说明（extract-test 暂不复用 preflight）：
  1) 本接口是单页规则预览工具，目的是快速验证 selector，不是批量采集任务；
     为了保持低交互成本，这里不进入人工确认暂停流程。
  2) 本接口严格只做“打开页面 -> 提取预览 -> 返回结果”，不会写数据库、
     不会创建 radar_runs / radar_raw_items，也不会调用 AI。
  3) 正式采集任务的人工确认和取消语义，仍应由采集编排链路保障（runPreflight + SSE 取消）。
  4) 不得把本接口扩展成正式入库采集逻辑；入库能力应在独立的正式任务接口实现。
*/
app.post('/api/radar/pages/:pageId/extract-test', asyncHandler(async (req, res) => {
  const pageId = Number(req.params.pageId);
  if (!Number.isInteger(pageId) || pageId <= 0) {
    return badRequest(res, 'invalid radar page id');
  }

  let pageRecord;
  try {
    pageRecord = db.getRadarPageById(pageId);
  } catch (err) {
    return badRequest(res, err.message);
  }
  if (!pageRecord) {
    return res.status(404).json({ error: 'radar_page_not_found' });
  }

  const hasRuleInBody = req.body && typeof req.body.rule === 'object' && req.body.rule !== null;
  let rule;
  if (hasRuleInBody) {
    try {
      rule = { ...buildRadarExtractRulePayload(req.body.rule), is_active: 1 };
    } catch (err) {
      return badRequest(res, err.message);
    }
  } else {
    const activeRule = db.getFirstActiveRadarExtractRuleByPageId(pageId);
    if (!activeRule) {
      return res.status(404).json({ error: 'radar_extract_rule_not_found' });
    }
    rule = activeRule;
  }

  let session = null;
  try {
    session = await launchBrowserSession();
    const page = session.page;
    if (!page) {
      return res.status(500).json({ error: 'radar_extract_test_browser_page_unavailable' });
    }
    const pageRef = createRadarPageRef(session);

    const requestedTestLimit = req.body?.test_page_limit ?? req.query?.test_page_limit;
    const defaultTestLimit = Number(pageRecord.pagination_enabled || 0) === 1
      ? Math.min(Number(pageRecord.page_limit || RADAR_PAGE_LIMIT_DEFAULT), RADAR_EXTRACT_TEST_LIMIT_DEFAULT)
      : null;
    let targets;
    try {
      targets = buildRadarPageFetchTargets(pageRecord, requestedTestLimit || defaultTestLimit);
    } catch (err) {
      return badRequest(res, err.message);
    }
    const pageResults = [];
    const seenKeysForTest = new Set();
    for (const target of targets) {
      try {
        const extracted = await fetchAndExtractRadarPageWithRecovery(pageRef, target, rule);
        const previewItems = extracted.items.slice(0, 50);
        const unavailable = extracted.unavailable;
        const note = unavailable.unavailable
          ? unavailable.message
          : (extracted.keyedItems.length === 0 ? getRadarNoValidItemsMessage(extracted.diagnostics) : '');
        const resultRow = {
          page_number: target.page_number,
          url: target.url,
          status: unavailable.unavailable ? 'failed' : 'success',
          count: Array.isArray(extracted.items) ? extracted.items.length : 0,
          valid_key_count: extracted.keyedItems.length,
          items: previewItems,
          note,
          diagnostics: extracted.diagnostics,
          error_message: unavailable.message,
          stop_reason: unavailable.unavailable ? unavailable.reason : '',
          ...buildRadarPageDiagnosticsSummary(extracted),
        };
        if (!unavailable.unavailable && extracted.keyedItems.length === 0) {
          if (target.is_paginated) {
            resultRow.status = 'stopped';
            resultRow.stop_reason = 'empty_page';
            resultRow.error_message = getRadarNoValidItemsMessage(extracted.diagnostics);
          } else {
            resultRow.status = 'failed';
            resultRow.stop_reason = 'no_valid_items';
            resultRow.error_message = getRadarNoValidItemsMessage(extracted.diagnostics);
          }
          resultRow.note = resultRow.error_message;
          pageResults.push(resultRow);
          break;
        }
        const isDuplicatePage = !unavailable.unavailable
          && extracted.keyedItems.length > 0
          && extracted.keyedItems.every((row) => seenKeysForTest.has(row.key));
        if (isDuplicatePage) {
          resultRow.status = 'stopped';
          resultRow.stop_reason = 'duplicate_page_in_run';
          resultRow.error_message = '当前分页去重后的 normalized_url 已全部在本次测试前序分页出现';
          resultRow.note = resultRow.error_message;
          pageResults.push(resultRow);
          break;
        }
        for (const { key } of extracted.keyedItems) {
          seenKeysForTest.add(key);
        }
        pageResults.push(resultRow);
        if (unavailable.unavailable) break;
      } catch (err) {
        pageResults.push({
          page_number: target.page_number,
          url: target.url,
          status: 'failed',
          count: 0,
          valid_key_count: 0,
          items: [],
          note: '打开或提取测试页面失败',
          diagnostics: err.recovery ? { page_recovery: err.recovery } : {},
          error_message: err.message,
          stop_reason: err.code || 'open_failed',
          page_wait_status: '',
          page_wait_waited_ms: 0,
          bodyTextLength: 0,
          bodyHtmlLength: 0,
          matched_nodes: 0,
        });
        break;
      }
    }
    const firstResult = pageResults[0] || {};
    res.json({
      page: pageRecord,
      rule,
      count: pageResults.reduce((sum, item) => sum + Number(item.count || 0), 0),
      valid_key_count: pageResults.reduce((sum, item) => sum + Number(item.valid_key_count || 0), 0),
      items: Array.isArray(firstResult.items) ? firstResult.items : [],
      note: firstResult.note || '',
      page_results: pageResults,
    });
  } finally {
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}));

app.post('/api/radar/projects/:projectId/run-preflight', asyncHandler(async (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  const selectedSourceId = req.body?.source_id === undefined || req.body?.source_id === null || req.body?.source_id === ''
    ? null
    : Number(req.body.source_id);
  if (selectedSourceId !== null && (!Number.isInteger(selectedSourceId) || selectedSourceId <= 0)) {
    return badRequest(res, 'invalid radar source id');
  }

  let sources = db.listEnabledRadarSources(projectId);
  if (selectedSourceId !== null) {
    sources = sources.filter((item) => Number(item.id) === selectedSourceId);
    if (sources.length === 0) {
      return res.status(404).json({ error: 'radar_enabled_source_not_found' });
    }
  }
  const sourceIdSet = new Set(sources.map((item) => Number(item.id)));
  let pages = db.listEnabledRadarPages(projectId);
  pages = pages.filter((page) => sourceIdSet.has(Number(page.source_id)));
  const entries = buildRadarRunPreflightEntries(sources, pages);
  if (entries.length === 0) {
    return res.json({
      skipped: true,
      pages: [],
      message: '没有可预先打开的雷达采集源首页，直接继续任务。',
    });
  }

  let session = null;
  try {
    session = await launchBrowserSession();
    const openedPages = await openPreflightPages(session, entries);
    const preflightTask = createPreflightTask({
      autoDelete: true,
      timeoutMs: PREFLIGHT_AUTODELETE_TIMEOUT_MS,
      cleanup: async () => {
        if (session) {
          await closeBrowserSession(session).catch((err) => console.error('[Chrome] 雷达预检关闭失败:', err));
          session = null;
        }
      },
    });
    res.json({
      skipped: false,
      type: 'paused_preflight',
      taskId: preflightTask.id,
      pages: openedPages,
      message: '请在几分钟内检查并确认每个雷达采集源首页是否已登录、是否通过 Cloudflare / 真人验证、是否能正常看到内容。超时后需重新点击运行。',
    });
  } catch (err) {
    if (session) {
      await closeBrowserSession(session).catch((closeErr) => console.error('[Chrome] 雷达预检关闭失败:', closeErr));
    }
    throw err;
  }
}));

app.post('/api/radar/projects/:projectId/run', asyncHandler(async (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  // 当前是开发版手动采集入口：
  // 1) 不做定时任务，不做无人值守循环；
  // 2) 同步 JSON 请求，仅在本请求生命周期内运行，不会在响应后继续后台执行；
  // 3) 暂未接入原有 preflight / SSE 可取消流程，后续正式版应升级为 SSE + preflight + 可取消任务状态。
  // TODO(radar-run-v2): 升级为 SSE + preflight + 显式可取消任务状态。
  let clientDisconnected = false;
  req.on('aborted', () => {
    clientDisconnected = true;
  });
  res.on('close', () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
    }
  });

  const errors = [];
  let totalPages = 0;
  let totalRawItems = 0;
  let newRawItems = 0;
  let successPages = 0;
  let failedPages = 0;
  const pageResults = [];

  const selectedSourceId = req.body?.source_id === undefined || req.body?.source_id === null || req.body?.source_id === ''
    ? null
    : Number(req.body.source_id);
  if (selectedSourceId !== null && (!Number.isInteger(selectedSourceId) || selectedSourceId <= 0)) {
    return badRequest(res, 'invalid radar source id');
  }

  let sources = db.listEnabledRadarSources(projectId);
  if (selectedSourceId !== null) {
    sources = sources.filter((item) => Number(item.id) === selectedSourceId);
    if (sources.length === 0) {
      return res.status(404).json({ error: 'radar_enabled_source_not_found' });
    }
  }
  const sourceIdSet = new Set(sources.map((item) => Number(item.id)));
  let pages = db.listEnabledRadarPages(projectId);
  pages = pages.filter((page) => sourceIdSet.has(Number(page.source_id)));
  const run = db.createRadarRun(projectId);

  let session = null;
  try {
    session = await launchBrowserSession();
    const browserPage = session.page;
    if (!browserPage) {
      throw new Error('radar run browser page unavailable');
    }
    const pageRef = createRadarPageRef(session);

    for (const page of pages) {
      if (clientDisconnected) {
        errors.push('客户端连接断开，已停止后续页面处理');
        break;
      }

      try {
        const rule = db.getFirstActiveRadarExtractRuleByPageId(page.id);
        if (!rule) {
          failedPages += 1;
          errors.push(`page#${page.id} 缺少启用的提取规则`);
          continue;
        }

        const targets = buildRadarPageFetchTargets(page);
        const seenKeysForPage = new Set();
        for (const target of targets) {
          if (clientDisconnected) {
            errors.push('客户端连接断开，已停止后续分页处理');
            break;
          }
          totalPages += 1;
          const baseResult = {
            radar_page_id: page.id,
            radar_page_name: page.name || '',
            source_id: page.source_id,
            source_name: page.source_name || '',
            page_number: target.page_number,
            url: target.url,
            status: 'success',
            stop_reason: '',
            count: 0,
            valid_key_count: 0,
            upserted_count: 0,
            new_raw_items: 0,
            diagnostics: {},
            error_message: '',
            page_wait_status: '',
            page_wait_waited_ms: 0,
            bodyTextLength: 0,
            bodyHtmlLength: 0,
            matched_nodes: 0,
          };
          try {
            const extracted = await fetchAndExtractRadarPageWithRecovery(pageRef, target, rule);
            Object.assign(baseResult, buildRadarPageDiagnosticsSummary(extracted));
            baseResult.diagnostics = extracted.diagnostics;
            if (extracted.unavailable.unavailable) {
              failedPages += 1;
              baseResult.status = 'failed';
              baseResult.stop_reason = extracted.unavailable.reason;
              baseResult.error_message = extracted.unavailable.message;
              errors.push(`page#${page.id} ${target.url} 不可用：${extracted.unavailable.message}`);
              pageResults.push(baseResult);
              break;
            }
            if (extracted.keyedItems.length === 0) {
              if (target.is_paginated) {
                baseResult.status = 'stopped';
                baseResult.stop_reason = 'empty_page';
                baseResult.error_message = getRadarNoValidItemsMessage(extracted.diagnostics);
                pageResults.push(baseResult);
                break;
              }
              failedPages += 1;
              baseResult.status = 'failed';
              baseResult.stop_reason = 'no_valid_items';
              baseResult.error_message = getRadarNoValidItemsMessage(extracted.diagnostics);
              errors.push(`page#${page.id} ${target.url} ${baseResult.error_message}`);
              pageResults.push(baseResult);
              break;
            }
            const isDuplicatePage = extracted.keyedItems.every((row) => seenKeysForPage.has(row.key));
            if (target.is_paginated && isDuplicatePage) {
              baseResult.status = 'stopped';
              baseResult.stop_reason = 'duplicate_page_in_run';
              baseResult.error_message = '当前分页去重后的 normalized_url 已全部在本次运行前序分页出现';
              pageResults.push(baseResult);
              break;
            }

            let pageCreated = 0;
            let pageTotal = 0;
            let skippedWithoutKey = 0;
            const seenAt = Date.now();
            for (const { key, item } of extracted.keyedItems) {
              const rawName = String(item.raw_name || '').trim();
              const normalizedRawName = normalizeRadarName(rawName);
              const normalizedUrl = String(item.normalized_url || '').trim();
              if (!key || !normalizedUrl) {
                skippedWithoutKey += 1;
                continue;
              }
              const upsert = db.upsertRadarRawItem({
                project_id: projectId,
                source_id: page.source_id,
                page_id: page.id,
                run_id: run.id,
                raw_name: rawName,
                raw_url: String(item.raw_url || '').trim(),
                normalized_url: normalizedUrl,
                normalized_raw_name: normalizedRawName,
                seen_at: seenAt,
              });
              pageTotal += 1;
              if (upsert.created) {
                pageCreated += 1;
              }
            }
            for (const { key } of extracted.keyedItems) {
              seenKeysForPage.add(key);
            }
            if (skippedWithoutKey > 0) {
              errors.push(`page#${page.id} ${target.url} 跳过 ${skippedWithoutKey} 个没有有效 item key 的条目`);
            }
            baseResult.upserted_count = pageTotal;
            baseResult.new_raw_items = pageCreated;
            pageResults.push(baseResult);
            successPages += 1;
            totalRawItems += pageTotal;
            newRawItems += pageCreated;
          } catch (err) {
            failedPages += 1;
            baseResult.status = 'failed';
            baseResult.stop_reason = err.code || 'open_failed';
            baseResult.error_message = err.message;
            if (err.recovery) {
              baseResult.diagnostics = { ...baseResult.diagnostics, page_recovery: err.recovery };
            }
            pageResults.push(baseResult);
            errors.push(`page#${page.id} ${target.url} 处理失败：${err.message}`);
            break;
          }
        }
      } catch (err) {
        failedPages += 1;
        errors.push(`page#${page.id} 处理失败：${err.message}`);
      }
    }
  } catch (err) {
    errors.push(`run 启动失败：${err.message}`);
  } finally {
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }

  const status = successPages === 0
    ? 'failed'
    : (failedPages > 0 || clientDisconnected ? 'partial_success' : 'success');
  const errorMessage = errors.slice(0, 20).join(' | ').slice(0, 4000);
  db.updateRadarRun(run.id, {
    status,
    finished_at: Date.now(),
    total_pages: totalPages,
    total_raw_items: totalRawItems,
    new_raw_items: newRawItems,
    error_message: errorMessage,
  });

  res.json({
    run_id: run.id,
    status,
    total_pages: totalPages,
    total_raw_items: totalRawItems,
    new_raw_items: newRawItems,
    errors,
    page_results: pageResults,
  });
}));

app.get('/api/radar/projects/:projectId/raw-items', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  try {
    const result = db.getRadarRawItems(projectId, {
      status: req.query.status,
      review_status: req.query.review_status,
      mapped_status: req.query.mapped_status,
      source_id: req.query.source_id,
      page_id: req.query.page_id,
      q: req.query.q,
      query: req.query.query,
      sort: req.query.sort,
      page: req.query.page,
      page_size: req.query.page_size,
    });
    res.json(result);
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.get('/api/radar/projects/:projectId/entities', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  try {
    res.json(db.listRadarEntities(projectId, req.query.q));
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.get('/api/radar/projects/:projectId/entities/distribution', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  try {
    const result = db.getRadarEntityDistribution(projectId, {
      q: req.query.q,
      minSources: req.query.minSources,
      onlySingleSource: req.query.onlySingleSource,
      min_sources: req.query.min_sources,
      only_single_source: req.query.only_single_source,
      page: req.query.page,
      pageSize: req.query.pageSize,
      page_size: req.query.page_size,
    });
    res.json(result);
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.get('/api/radar/projects/:projectId/summary', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  try {
    res.json(db.getRadarProjectSummary(projectId));
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/radar/raw-items/:rawItemId/review-status', (req, res) => {
  const rawItemId = Number(req.params.rawItemId);
  if (!Number.isInteger(rawItemId) || rawItemId <= 0) {
    return badRequest(res, 'invalid radar raw item id');
  }

  try {
    const options = {};
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'review_note')) {
      options.review_note = normalizeOptionalText(req.body.review_note, 5000);
    }
    const rawItem = db.updateRadarRawItemReviewStatus(rawItemId, req.body?.review_status, options);
    if (!rawItem) {
      return res.status(404).json({ error: 'radar_raw_item_not_found' });
    }
    res.json({ ok: true, raw_item: rawItem });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/radar/projects/:projectId/raw-items/bulk-review-status', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }
  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  try {
    const filters = req.body && typeof req.body.filters === 'object' ? req.body.filters : {};
    const result = db.bulkUpdateRadarRawItemReviewStatus(projectId, req.body?.review_status, {
      source_id: filters.source_id,
      page_id: filters.page_id,
      q: filters.q ?? filters.query,
      review_status: filters.review_status ?? filters.reviewStatus,
      mapped_status: filters.mapped_status ?? filters.mappedStatus,
      status: filters.status,
    });
    res.json(result);
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/radar/projects/:projectId/auto-normalize-preview', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }
  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  try {
    const preview = buildRadarAutoNormalizePreview(projectId, {
      scope: req.body?.scope,
      filters: req.body?.filters,
    });
    res.json({
      totalUnmapped: preview.totalUnmapped,
      applicableCount: preview.applicableCount,
      existingEntityCount: preview.existingEntityCount,
      newEntityCount: preview.newEntityCount,
      skippedCount: preview.skippedCount,
      skipReasons: preview.skipReasons,
      samples: preview.samples,
    });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/radar/projects/:projectId/auto-normalize-apply', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }
  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  try {
    const preview = buildRadarAutoNormalizePreview(projectId, {
      scope: req.body?.scope,
      filters: req.body?.filters,
    });
    const applyRows = preview.applicableRows.map((row) => ({
      raw_item_id: row.raw_item_id,
      suggested_unique_name: row.suggestedUniqueName,
    }));
    const result = db.applyRadarAutoNormalizeBySuggestedNames(
      projectId,
      applyRows,
      String(project.object_type || 'item').trim() || 'item',
    );
    res.json(result);
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/radar/projects/:projectId/entities', (req, res) => {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    return badRequest(res, 'invalid radar project id');
  }

  const project = db.getRadarProject(projectId);
  if (!project) {
    return res.status(404).json({ error: 'radar_project_not_found' });
  }

  let uniqueName;
  try {
    uniqueName = requireString(req.body.unique_name, 'unique_name', 200);
  } catch (err) {
    return badRequest(res, err.message);
  }

  try {
    const entity = db.createRadarEntity({
      project_id: projectId,
      unique_name: uniqueName,
      entity_type: normalizeOptionalText(req.body.entity_type, 100) || 'item',
      note: normalizeOptionalText(req.body.note, 5000),
    });
    res.json({ ok: true, entity });
  } catch (err) {
    if (err.message === 'radar entity unique_name already exists') {
      return res.status(409).json({ error: 'radar_entity_unique_name_exists' });
    }
    badRequest(res, err.message);
  }
});

app.put('/api/radar/entities/:id', (req, res) => {
  const entityId = Number(req.params.id);
  if (!Number.isInteger(entityId) || entityId <= 0) {
    return badRequest(res, 'invalid radar entity id');
  }

  const hasAnyField = ['unique_name', 'entity_type', 'note']
    .some((key) => Object.prototype.hasOwnProperty.call(req.body || {}, key));
  if (!hasAnyField) {
    return badRequest(res, 'no updatable fields provided');
  }

  const payload = {};
  if (Object.prototype.hasOwnProperty.call(req.body, 'unique_name')) {
    try {
      payload.unique_name = requireString(req.body.unique_name, 'unique_name', 200);
    } catch (err) {
      return badRequest(res, err.message);
    }
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'entity_type')) {
    payload.entity_type = normalizeOptionalText(req.body.entity_type, 100) || 'item';
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'note')) {
    payload.note = normalizeOptionalText(req.body.note, 5000);
  }

  try {
    const entity = db.updateRadarEntity(entityId, payload);
    if (!entity) {
      return res.status(404).json({ error: 'radar_entity_not_found' });
    }
    res.json({ ok: true, entity });
  } catch (err) {
    if (err.message === 'radar entity unique_name already exists') {
      return res.status(409).json({ error: 'radar_entity_unique_name_exists' });
    }
    badRequest(res, err.message);
  }
});

app.delete('/api/radar/entities/:id', (req, res) => {
  const entityId = Number(req.params.id);
  if (!Number.isInteger(entityId) || entityId <= 0) {
    return badRequest(res, 'invalid radar entity id');
  }

  try {
    const result = db.softDeleteRadarEntity(entityId);
    if (!result.ok) {
      return res.status(404).json({ error: 'radar_entity_not_found' });
    }
    res.json({ ok: true, result });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/radar/raw-items/:rawItemId/map', (req, res) => {
  const rawItemId = Number(req.params.rawItemId);
  if (!Number.isInteger(rawItemId) || rawItemId <= 0) {
    return badRequest(res, 'invalid radar raw item id');
  }

  let rawItem;
  try {
    rawItem = db.getRadarRawItemById(rawItemId);
  } catch (err) {
    return badRequest(res, err.message);
  }
  if (!rawItem) {
    return res.status(404).json({ error: 'radar_raw_item_not_found' });
  }

  const hasEntityId = Object.prototype.hasOwnProperty.call(req.body || {}, 'entity_id');
  const hasUniqueName = Object.prototype.hasOwnProperty.call(req.body || {}, 'unique_name');
  if (!hasEntityId && !hasUniqueName) {
    return badRequest(res, 'entity_id or unique_name is required');
  }
  if (hasEntityId && hasUniqueName) {
    return badRequest(res, 'entity_id and unique_name are mutually exclusive');
  }

  let entity = null;
  try {
    if (hasEntityId) {
      const entityId = Number(req.body.entity_id);
      if (!Number.isInteger(entityId) || entityId <= 0) {
        return badRequest(res, 'invalid radar entity id');
      }
      entity = db.getRadarEntityById(entityId);
      if (!entity) {
        return res.status(404).json({ error: 'radar_entity_not_found' });
      }
      if (Number(entity.project_id) !== Number(rawItem.project_id)) {
        return res.status(400).json({ error: 'radar_entity_project_mismatch' });
      }
    } else {
      const uniqueName = requireString(req.body.unique_name, 'unique_name', 200);
      entity = db.createRadarEntity({
        project_id: rawItem.project_id,
        unique_name: uniqueName,
        entity_type: normalizeOptionalText(req.body.entity_type, 100) || 'item',
        note: normalizeOptionalText(req.body.note, 5000),
      });
    }

    let alias = null;
    if (!String(rawItem.normalized_url || '').trim()) {
      const normalizedRawName = String(rawItem.normalized_raw_name || '').trim() || normalizeRadarName(rawItem.raw_name || '');
      if (!normalizedRawName) {
        return badRequest(res, 'radar raw item normalized_raw_name is required');
      }
      // Only URL-less legacy entries use name aliases; link items are mapped independently.
      alias = db.upsertRadarEntityAlias({
        project_id: rawItem.project_id,
        entity_id: entity.id,
        raw_name: rawItem.raw_name,
        normalized_raw_name: normalizedRawName,
      });
    }

    db.setRadarRawItemEntity(rawItem.id, entity.id);
    const observation = db.upsertRadarObservation({
      project_id: rawItem.project_id,
      entity_id: entity.id,
      source_id: rawItem.source_id,
      page_id: rawItem.page_id,
      raw_item_id: rawItem.id,
      first_seen_at: rawItem.first_seen_at,
      last_seen_at: rawItem.last_seen_at,
      seen_count: rawItem.seen_count,
    });

    const mappedRawItem = db.getRadarRawItemById(rawItem.id);
    res.json({
      ok: true,
      raw_item: mappedRawItem,
      entity,
      alias,
      observation,
    });
  } catch (err) {
    if (err.message === 'radar entity unique_name already exists') {
      return res.status(409).json({ error: 'radar_entity_unique_name_exists' });
    }
    if (err.message === 'radar alias conflict') {
      return res.status(409).json({ error: 'radar_alias_conflict' });
    }
    badRequest(res, err.message);
  }
});

app.post('/api/radar/raw-items/:rawItemId/unmap', (req, res) => {
  const rawItemId = Number(req.params.rawItemId);
  if (!Number.isInteger(rawItemId) || rawItemId <= 0) {
    return badRequest(res, 'invalid radar raw item id');
  }

  let rawItem;
  try {
    rawItem = db.getRadarRawItemById(rawItemId);
  } catch (err) {
    return badRequest(res, err.message);
  }
  if (!rawItem) {
    return res.status(404).json({ error: 'radar_raw_item_not_found' });
  }

  try {
    db.setRadarRawItemEntity(rawItem.id, null);
    // 注意：按约定 unmap 不删除 alias，保留人工确认过的映射关系。
    const unmappedRawItem = db.getRadarRawItemById(rawItem.id);
    res.json({ ok: true, raw_item: unmappedRawItem });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.put('/api/radar/extract-rules/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar extract rule id');
  }

  const hasAnyField = ['selector_type', 'selector_text', 'item_selector', 'name_selector', 'link_selector', 'attr_name', 'is_active']
    .some((key) => Object.prototype.hasOwnProperty.call(req.body || {}, key));
  if (!hasAnyField) {
    return badRequest(res, 'no updatable fields provided');
  }

  const payload = {};
  if (Object.prototype.hasOwnProperty.call(req.body, 'selector_type')) {
    try {
      payload.selector_type = normalizeRadarSelectorType(req.body.selector_type);
    } catch (err) {
      return badRequest(res, err.message);
    }
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'selector_text')) {
    payload.selector_text = normalizeOptionalText(req.body.selector_text, 2000);
    if (!payload.selector_text) {
      return badRequest(res, 'selector_text is required');
    }
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'item_selector')) {
    payload.item_selector = normalizeOptionalText(req.body.item_selector, 2000);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'name_selector')) {
    payload.name_selector = normalizeOptionalText(req.body.name_selector, 2000);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'link_selector')) {
    payload.link_selector = normalizeOptionalText(req.body.link_selector, 2000);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'attr_name')) {
    payload.attr_name = normalizeOptionalText(req.body.attr_name, 200);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'is_active')) {
    payload.is_active = req.body.is_active;
  }

  try {
    const rule = db.updateRadarExtractRule(id, payload);
    if (!rule) {
      return res.status(404).json({ error: 'radar_extract_rule_not_found' });
    }
    res.json({ ok: true, rule });
  } catch (err) {
    if (err.message === 'radar page not found') {
      return res.status(404).json({ error: 'radar_page_not_found' });
    }
    badRequest(res, err.message);
  }
});

app.delete('/api/radar/extract-rules/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return badRequest(res, 'invalid radar extract rule id');
  }

  try {
    const result = db.deleteRadarExtractRule(id);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'radar_extract_rule_not_found' });
    }
    res.json({ ok: true, deleted: result.changes });
  } catch (err) {
    badRequest(res, err.message);
  }
});

app.post('/api/preflight/:id/continue', asyncHandler(async (req, res) => {
  const task = preflightTasks.get(req.params.id);
  if (!task) {
    return res.status(404).json({ error: 'preflight_task_not_found' });
  }
  if (task.autoDelete) {
    await finalizePreflightTask(req.params.id, { decision: 'continue' });
  } else {
    task.resolveDecision('continue');
  }
  res.json({ ok: true });
}));

app.post('/api/preflight/:id/cancel', asyncHandler(async (req, res) => {
  const task = preflightTasks.get(req.params.id);
  if (!task) {
    return res.status(404).json({ error: 'preflight_task_not_found' });
  }
  if (task.autoDelete) {
    await finalizePreflightTask(req.params.id, { decision: 'cancel' });
  } else {
    task.resolveDecision('cancel');
  }
  res.json({ ok: true });
}));

function readAnalysisType(body) {
  const key = ['analysis_type', 'analysisType'].find((name) => Object.hasOwn(body, name));
  return key === undefined ? undefined : analysisType(body[key]);
}

app.post('/api/sources', (req, res) => {
  try {
    const name = requireString(req.body.name, 'name', 120);
    const url = normalizeHttpUrl(req.body.url);
    const analyzeLimit = normalizeMaxPages(req.body.analyzeLimit ?? req.body.maxPages, 3);
    const discoverPageLimit = normalizeDiscoverPageLimit(req.body.discoverPageLimit, 1);
    const sourceType = normalizeSourceType(req.body.sourceType || req.body.source_type || 'auto');
    const observationDelayHours = normalizeObservationDelayHours(req.body.observationDelayHours, 24);
    const existing = db.getSources().find((source) => source.url === url);
    let source = db.addSource(name, url, analyzeLimit, sourceType, observationDelayHours, discoverPageLimit, null, readAnalysisType(req.body));
    const siteId = req.body.siteId ?? req.body.site_id;
    if (siteId !== undefined && siteId !== null && siteId !== '') {
      source = db.updateProfile(source.id, { site_id: Number(siteId) }) || source;
    }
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

app.post('/api/crawl-sites/:siteId/profiles', (req, res) => {
  const siteId = Number(req.params.siteId);
  if (!Number.isInteger(siteId) || siteId <= 0) return badRequest(res, 'invalid site id');
  try {
    const profile = db.createProfile(siteId, {
      name: requireString(req.body.name, 'name', 120),
      url: normalizeHttpUrl(req.body.url),
      analyzeLimit: normalizeMaxPages(req.body.analyzeLimit ?? req.body.maxPages, 3),
      discoverPageLimit: normalizeDiscoverPageLimit(req.body.discoverPageLimit, 1),
      sourceType: normalizeSourceType(req.body.sourceType || req.body.source_type || 'auto'),
      observationDelayHours: normalizeObservationDelayHours(req.body.observationDelayHours, 24),
      analysisType: readAnalysisType(req.body),
    });
    res.json({ ok: true, profile });
  } catch (err) {
    if (err.message === 'site_not_found') return res.status(404).json({ error: err.message });
    badRequest(res, err.message);
  }
});

app.put('/api/crawl-profiles/:id', requireIdleCrawl, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid profile id');
  const source = db.getSourceById(id);
  if (!source) return res.status(404).json({ error: 'profile_not_found' });
  const payload = {};
  try {
    const type = readAnalysisType(req.body);
    if (type !== undefined) payload.analysis_type = type;
  } catch (err) {
    return badRequest(res, err.message);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'name')) payload.name = requireString(req.body.name, 'name', 120);
  if (Object.prototype.hasOwnProperty.call(req.body, 'source_type') || Object.prototype.hasOwnProperty.call(req.body, 'sourceType')) {
    payload.source_type = normalizeSourceType(req.body.source_type ?? req.body.sourceType ?? source.source_type);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'is_active') || Object.prototype.hasOwnProperty.call(req.body, 'isActive')) {
    payload.is_active = Boolean(req.body.is_active ?? req.body.isActive);
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'site_id') || Object.prototype.hasOwnProperty.call(req.body, 'siteId')) {
    payload.site_id = Number(req.body.site_id ?? req.body.siteId);
  }
  const profile = db.updateProfile(id, payload);
  res.json({ ok: true, profile });
});

app.delete('/api/crawl-profiles/:id', (req, res) => {
  const source = db.getSourceById(req.params.id);
  if (!source) return res.status(404).json({ error: 'profile_not_found' });
  res.json({ ok: true, result: db.deleteSource(source.id) });
});

app.post('/api/sources/:id/toggle', (req, res) => {
  db.toggleSource(req.params.id, req.body.isActive);
  res.json({ ok: true });
});

app.post('/api/sources/:id/max-pages', requireIdleCrawl, (req, res) => {
  let maxPages;
  try {
    maxPages = normalizeMaxPages(req.body.maxPages, 3);
  } catch (err) {
    return badRequest(res, err.message);
  }

  db.updateSourceMaxPages(req.params.id, maxPages);
  res.json({ ok: true });
});

function normalizeCrawlSettings(body, current = {}) {
  return {
    analyzeLimit: normalizeMaxPages(body.analyzeLimit ?? body.maxPages, current.max_pages ?? 3),
    observationDelayHours: normalizeObservationDelayHours(body.observationDelayHours, current.observation_delay_hours ?? 24),
    discoverPageLimit: normalizeDiscoverPageLimit(body.discoverPageLimit, current.discover_page_limit ?? 1),
  };
}

function requireIdleCrawl(req, res, next) {
  if (crawlCompletion.snapshot().running) return res.status(409).json({ error: '采集任务进行中，暂不能修改采集设置。' });
  next();
}

app.post('/api/crawl-profiles/crawl-settings/batch', requireIdleCrawl, (req, res) => {
  const { ids, ...input } = req.body;
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    return badRequest(res, '请选择有效的规则组。');
  }
  if (![input.analyzeLimit ?? input.maxPages, input.observationDelayHours, input.discoverPageLimit]
    .some((value) => value != null && value !== '')) return badRequest(res, '请至少填写一项采集设置。');
  const updates = [];
  for (const id of new Set(ids)) {
    const source = db.getSourceById(id);
    if (!source) return res.status(404).json({ error: `规则组 ${id} 不存在，未修改任何设置。` });
    try {
      updates.push({ id, ...normalizeCrawlSettings(input, source) });
    } catch (err) {
      return badRequest(res, err.message);
    }
  }
  res.json({ ok: true, count: db.updateBatchSourceCrawlSettings(updates) });
});

app.post('/api/sources/:id/crawl-settings', requireIdleCrawl, (req, res) => {
  let settings;
  try {
    settings = normalizeCrawlSettings(req.body);
  } catch (err) {
    return badRequest(res, err.message);
  }
  db.updateSourceCrawlSettings(req.params.id, settings.analyzeLimit, settings.observationDelayHours, settings.discoverPageLimit);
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

app.post('/api/crawl-profiles/:profileId/pages', (req, res) => {
  const profileId = Number(req.params.profileId);
  if (!Number.isInteger(profileId) || profileId <= 0) return badRequest(res, 'invalid profile id');
  try {
    const page = db.createCrawlPage(profileId, {
      name: requireString(req.body.name, 'name', 200),
      url: normalizeHttpUrl(req.body.url),
      is_active: req.body.is_active ?? req.body.isActive ?? true,
      is_primary: req.body.is_primary ?? req.body.isPrimary ?? false,
    });
    res.json({ ok: true, page });
  } catch (err) {
    if (err.message === 'source_not_found') return res.status(404).json({ error: err.message });
    badRequest(res, normalizeCrawlPageErrorMessage(err));
  }
});

app.put('/api/crawl-pages/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid page id');
  const page = db.getCrawlPageById(id);
  if (!page) return res.status(404).json({ error: 'page_not_found' });
  let nextUrl;
  try {
    nextUrl = Object.prototype.hasOwnProperty.call(req.body, 'url') ? normalizeHttpUrl(req.body.url) : undefined;
  } catch (err) {
    return badRequest(res, err.message);
  }
  try {
    const updated = db.updateCrawlPage(id, {
      name: Object.prototype.hasOwnProperty.call(req.body, 'name') ? requireString(req.body.name, 'name', 200) : undefined,
      url: nextUrl,
      is_active: req.body.is_active ?? req.body.isActive,
      is_primary: req.body.is_primary ?? req.body.isPrimary,
    });
    res.json({ ok: true, page: updated });
  } catch (err) {
    badRequest(res, normalizeCrawlPageErrorMessage(err));
  }
});

app.post('/api/crawl-pages/:id/toggle', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid page id');
  const page = db.getCrawlPageById(id);
  if (!page) return res.status(404).json({ error: 'page_not_found' });
  try {
    const updated = db.updateCrawlPage(id, { is_active: req.body.is_active ?? req.body.isActive });
    res.json({ ok: true, page: updated });
  } catch (err) {
    badRequest(res, normalizeCrawlPageErrorMessage(err));
  }
});

app.delete('/api/crawl-pages/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid page id');
  const page = db.getCrawlPageById(id);
  if (!page) return res.status(404).json({ error: 'page_not_found' });
  try {
    res.json({ ok: true, result: db.deleteCrawlPage(id) });
  } catch (err) {
    badRequest(res, normalizeCrawlPageErrorMessage(err));
  }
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
    endpoint_id: aiMeta.endpoint_id || endpoint.id || '',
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
  const selectedIds = getSelectedAiEndpointIds();
  const { endpoint: extraction, briefEndpoint: brief } = getPostAnalysisEndpoints(selectedIds);
  const endpoints = getSafeAiEndpointConfigs().map((endpoint) => ({
    ...endpoint,
    participatesInAnalysis: selectedIds.includes(endpoint.id),
  }));
  res.json({
    listedCount: endpoints.length,
    configuredCount: endpoints.filter((endpoint) => endpoint.usable).length,
    postAnalysisEndpointIds: { extraction: extraction?.id ?? null, brief: brief?.id ?? null },
    endpoints,
  });
});

app.post('/api/settings/ai-endpoints/selection', (req, res) => {
  const requestedIds = Array.isArray(req.body?.endpointIds) ? req.body.endpointIds.map(String) : [];
  const usableIds = new Set(getAiEndpoints().map((endpoint) => endpoint.id));
  const endpointIds = [...new Set(requestedIds)].filter((id) => usableIds.has(id));
  if (endpointIds.length === 0) {
    return badRequest(res, 'at least one usable ai endpoint must be selected');
  }
  db.setAppSetting('analysis_ai_endpoint_ids', JSON.stringify(endpointIds));
  res.json({ ok: true, endpointIds });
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
  const pageId = req.query.pageId ? Number(req.query.pageId) : null;
  const urlKeyword = String(req.query.urlKeyword || '').trim().slice(0, 500);
  res.json(db.getSourceCollectedUrls(source.id, page, pageSize, urlKeyword, pageId));
});

app.get('/api/crawl-pages/:id/collected-urls', (req, res) => {
  const pageRow = db.getCrawlPageById(req.params.id);
  if (!pageRow) {
    return res.status(404).json({ error: 'page_not_found' });
  }

  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 20;
  const urlKeyword = String(req.query.urlKeyword || '').trim().slice(0, 500);
  res.json(db.getPageCollectedUrls(pageRow.id, page, pageSize, urlKeyword));
});

app.get('/api/crawl-profiles/:profileId/collected-urls', (req, res) => {
  const source = db.getSourceById(req.params.profileId);
  if (!source) {
    return res.status(404).json({ error: 'profile_not_found' });
  }

  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 20;
  const pageId = req.query.pageId ? Number(req.query.pageId) : null;
  const urlKeyword = String(req.query.urlKeyword || '').trim().slice(0, 500);
  res.json(db.getSourceCollectedUrls(source.id, page, pageSize, urlKeyword, pageId));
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

  const pageId = req.body?.pageId ? Number(req.body.pageId) : null;
  const result = db.deleteObservedUrl(source.id, url, pageId);
  res.json({ ok: true, deleted: result.changes });
});

app.post('/api/sources/:id/observed-url/recover', (req, res) => {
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

  const pageId = req.body?.pageId ? Number(req.body.pageId) : null;
  const result = db.recoverObservedUrl(source.id, url, pageId);
  res.json({ ok: true, recovered: result.changes });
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
  const source = db.getSourceById(req.params.sourceId);
  if (!source) {
    return res.status(404).send('source_not_found');
  }
  const entries = buildPageRunEntriesForProfile(source);
  await executeCrawlEntries(req, res, entries, 'combined');
}));

app.post('/api/crawl/source/:sourceId/discover', asyncHandler(async (req, res) => {
  const source = db.getSourceById(req.params.sourceId);
  if (!source) {
    return res.status(404).send('source_not_found');
  }
  await executeCrawlEntries(req, res, buildPageRunEntriesForProfile(source), 'discover');
}));

app.post('/api/crawl/source/:sourceId/analyze', asyncHandler(async (req, res) => {
  const source = db.getSourceById(req.params.sourceId);
  if (!source) {
    return res.status(404).send('source_not_found');
  }
  await executeCrawlEntries(req, res, buildPageRunEntriesForProfile(source), 'analyze');
}));

app.post('/api/crawl/all', asyncHandler(async (req, res) => {
  await executeCrawlEntries(req, res, getAllActivePageEntries(), 'combined');
}));

app.post('/api/crawl/all/cycle', asyncHandler(async (req, res) => {
  await executeCrawlEntries(req, res, getAllActivePageEntries(), 'cycle');
}));

app.post('/api/crawl/all/discover', asyncHandler(async (req, res) => {
  await executeCrawlEntries(req, res, getAllActivePageEntries(), 'discover');
}));

app.post('/api/crawl/all/analyze', asyncHandler(async (req, res) => {
  await executeCrawlEntries(req, res, getAllActivePageEntries(), 'analyze');
}));

app.post('/api/crawl/profile/:profileId/discover', asyncHandler(async (req, res) => {
  const source = db.getSourceById(req.params.profileId);
  if (!source) {
    return res.status(404).send('profile_not_found');
  }
  await executeCrawlEntries(req, res, buildPageRunEntriesForProfile(source), 'discover');
}));

app.post('/api/crawl/profile/:profileId/analyze', asyncHandler(async (req, res) => {
  const source = db.getSourceById(req.params.profileId);
  if (!source) {
    return res.status(404).send('profile_not_found');
  }
  await executeCrawlEntries(req, res, buildPageRunEntriesForProfile(source), 'analyze');
}));

app.post('/api/crawl/page/:pageId/discover', asyncHandler(async (req, res) => {
  const crawlPage = db.getCrawlPageById(req.params.pageId);
  if (!crawlPage) {
    return res.status(404).send('page_not_found');
  }
  const source = db.getSourceById(crawlPage.source_id);
  if (!source || !isRunnableEntry(source, crawlPage)) {
    return res.status(409).send('page_not_active');
  }
  await executeCrawlEntries(req, res, [{ source, page: crawlPage }], 'discover');
}));

app.post('/api/crawl/page/:pageId/analyze', asyncHandler(async (req, res) => {
  const crawlPage = db.getCrawlPageById(req.params.pageId);
  if (!crawlPage) {
    return res.status(404).send('page_not_found');
  }
  const source = db.getSourceById(crawlPage.source_id);
  if (!source || !isRunnableEntry(source, crawlPage)) {
    return res.status(409).send('page_not_active');
  }
  await executeCrawlEntries(req, res, [{ source, page: crawlPage }], 'analyze');
}));

app.post('/api/crawl/site/:siteId/discover', asyncHandler(async (req, res) => {
  const siteId = Number(req.params.siteId);
  const site = db.getCrawlSiteById(siteId);
  if (!site) {
    return res.status(404).send('site_not_found');
  }
  const entries = db.getSources()
    .filter((source) => Number(source.site_id) === siteId && Number(source.is_active) !== 0)
    .flatMap((source) => buildPageRunEntriesForProfile(source));
  await executeCrawlEntries(req, res, entries, 'discover');
}));

app.post('/api/crawl/site/:siteId/analyze', asyncHandler(async (req, res) => {
  const siteId = Number(req.params.siteId);
  const site = db.getCrawlSiteById(siteId);
  if (!site) {
    return res.status(404).send('site_not_found');
  }
  const entries = db.getSources()
    .filter((source) => Number(source.site_id) === siteId && Number(source.is_active) !== 0)
    .flatMap((source) => buildPageRunEntriesForProfile(source));
  await executeCrawlEntries(req, res, entries, 'analyze');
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

app.get('/api/posts/comparison', (req, res) => {
  res.json(db.getPostsComparison({
    page: req.query.page,
    pageSize: req.query.pageSize,
    titleKeyword: String(req.query.titleKeyword || '').trim().slice(0, 100),
    sourceId: req.query.sourceId,
    endpointId: req.query.endpointId,
    resultStatus: req.query.resultStatus,
  }));
});

app.get('/api/posts/:id/comparison', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid post id');
  const post = db.getPostComparisonDetail(id);
  if (!post) return res.status(404).json({ error: 'post_not_found' });
  res.json(post);
});

const postDigestStatuses = ['unread', 'read', 'favorite'];

app.get('/api/post-digests', (req, res) => {
  const status = req.query.status ?? 'unread';
  const page = Number(req.query.page ?? 1);
  if (!postDigestStatuses.includes(status)) return badRequest(res, 'invalid digest status');
  if (!Number.isSafeInteger(page) || page < 1) return badRequest(res, 'invalid page');
  res.json(db.listPostDigests(status, page));
});

app.patch('/api/post-digests/:postId', (req, res) => {
  const postId = Number(req.params.postId);
  const status = req.body?.status;
  if (!Number.isSafeInteger(postId) || postId < 1) return badRequest(res, 'invalid post id');
  if (!postDigestStatuses.includes(status)) return badRequest(res, 'invalid digest status');
  if (!db.updatePostDigestStatus(postId, status)) return res.status(404).json({ error: 'digest_not_found' });
  res.json({ ok: true });
});

app.get('/api/opportunities', (req, res) => {
  db.expireExperiments();
  const result = db.getOpportunities({
    page: req.query.page,
    pageSize: req.query.pageSize,
    scoreScope: req.query.scoreScope,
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
  });
  const references = getSimilarDemandReferences(result.items.map((item) => item.id));
  res.json({ ...result, items: result.items.map((item) => ({ ...item, similar_post_count: references.get(item.id)?.post_count ?? 0 })) });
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

app.get('/api/experiments', (req, res) => res.json({ items: db.getExperiments(req.query.active === '1'), limit: experimentLimit }));
let clusterBusy = false;
function buildWeeklyClusters(now = Date.now()) {
  const signals = db.getSignalCorpus(weekKey(now) - 21 * DAY).filter((row) => row.vector);
  return clusterSignals(signals, clusterOptions(config, now)).filter((item) => item.recent > 0);
}

function weeklySignalClusters() {
  const now = Date.now(), week = weekKey(now);
  const saved = db.getSignalClusters(week);
  const protectedItems = new Map(saved.filter((item) => item.result || item.review).map((item) => [item.anchor, item]));
  const preview = buildWeeklyClusters(now).filter((item) => !protectedItems.has(item.anchor));
  const items = [...protectedItems.values(), ...preview.map((item) => ({ ...item, week }))]
    .sort((a, b) => b.score - a.score || a.anchor - b.anchor);
  return { week, items: items.map(({ signal_ids, ...item }) => ({
    ...item, evidence: selectEvidence(db.getSignalsByIds(signal_ids), 5),
  })), sources: db.getSignalSourceReviews() };
}

app.get('/api/signal-clusters', (req, res) => res.json(weeklySignalClusters()));
app.post('/api/signal-clusters/rebuild', async (req, res, next) => {
  if (clusterBusy) return res.status(409).json({ error: 'cluster_job_running' });
  clusterBusy = true;
  try {
    const now = Date.now(), week = weekKey(now);
    const signals = db.getSignalCorpus(week - 21 * DAY);
    for (const row of signals) {
      if (row.vector) continue;
      await indexSignal(row);
    }
    db.saveSignalClusters(week, buildWeeklyClusters(now));
    return res.json(weeklySignalClusters());
  } catch (err) { return next(err); }
  finally { clusterBusy = false; }
});

app.post('/api/signal-clusters/synthesize', async (req, res, next) => {
  if (clusterBusy) return res.status(409).json({ error: 'cluster_job_running' });
  const now = Date.now(), week = weekKey(now);
  const topN = Math.max(0, Math.floor(config.SIGNAL_CLUSTER_TOP_N));
  db.saveSignalClusters(week, buildWeeklyClusters(now));
  const items = db.getSignalClusters(week);
  const grading = clusterOptions(config);
  const targets = items.filter((item) => item.grade && item.review !== 'rejected' && !item.result)
    .filter((item) => {
      const members = db.getSignalsByIds(item.signal_ids);
      return members.length === item.signal_ids.length && gradeDemand(members, grading) === item.grade;
    })
    .slice(0, Math.max(0, topN - db.countSignalClusterAttempts(week)));
  if (!targets.length) return res.json(weeklySignalClusters());
  const endpoint = signalEndpoint(config.SIGNAL_SYNTHESIS_ENDPOINT_ID);
  if (!endpoint) return badRequest(res, 'synthesis_endpoint_unavailable');
  clusterBusy = true;
  try {
    const rules = db.getActiveHardRejectRules();
    for (const item of targets) {
      const members = db.getSignalsByIds(item.signal_ids, { includeVectors: true });
      if (members.length !== item.signal_ids.length || gradeDemand(members, grading) !== item.grade || !db.claimSignalCluster(week, item.anchor)) continue;
      try {
        const trigger = members.find((row) => row.id === item.anchor);
        const post = { id: trigger.post_id, title: trigger.title, url: trigger.url };
        if (await matchBlacklistBeforeBrief({ post, trigger, evidence: members })) {
          db.finishSignalCluster(week, item.anchor, 'blacklisted');
          continue;
        }
        const evidence = selectEvidence(members);
        const sellers = db.getSignalsByIds(item.seller_signal_ids || []).filter((row) => row.side === 'seller').slice(0, 5);
        const { analysis } = await requestDemandBrief({ title: `${item.role}：${item.task}`, evidence: [...evidence, ...sellers],
          grade: item.grade, endpoint });
        const result = evaluateDemandBrief(analysis, evidence, { grade: item.grade, endpoint, rules, role: item.role, score: item.score });
        if (!result.opportunity) {
          db.finishSignalCluster(week, item.anchor, result.status, null, [], result.verdict); continue;
        }
        const { opportunityId, blacklisted } = await saveOpportunityWithVector(result.opportunity, { blacklistPost: post });
        if (blacklisted) {
          db.finishSignalCluster(week, item.anchor, 'blacklisted', null, [], result.verdict);
          continue;
        }
        db.finishSignalCluster(week, item.anchor, 'accepted', opportunityId, [...evidence, ...sellers], result.verdict);
      } catch (err) {
        db.finishSignalCluster(week, item.anchor, 'failed');
        console.error('[聚类综合]', err.name);
      }
    }
    return res.json(weeklySignalClusters());
  } catch (err) { return next(err); }
  finally { clusterBusy = false; }
});

app.post('/api/signal-clusters/:week/:anchor/review', (req, res) => {
  const week = Number(req.params.week), anchor = Number(req.params.anchor), review = req.body?.review;
  if (!Number.isSafeInteger(week) || !Number.isSafeInteger(anchor) || !['confirmed', 'rejected', 'later'].includes(review)) return badRequest(res, 'invalid_cluster_review');
  if (!db.reviewSignalCluster(week, anchor, review)) return res.status(404).json({ error: 'cluster_not_found' });
  return res.json(weeklySignalClusters());
});

app.get('/api/opportunities/:id/signals', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(res, 'invalid opportunity id');
  return res.json(db.getOpportunitySignals(id));
});
app.get('/api/experiment-stats', (req, res) => res.json(db.getExperimentStats()));

app.post('/api/opportunities/:id/experiment', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid opportunity id');
  const error = db.startExperiment(id, req.body?.plan, experimentLimit);
  if (error) return res.status(error === 'opportunity_not_found' ? 404 : error === 'invalid_experiment_plan' ? 400 : 409).json({ error });
  return res.status(201).json({ ok: true });
});

app.post('/api/opportunities/:id/experiment/conclude', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid opportunity id');
  const error = db.concludeExperiment(id, req.body?.status, req.body?.note);
  if (error) return res.status(error === 'experiment_not_active' ? 409 : 400).json({ error });
  return res.json({ ok: true });
});

app.get('/api/opportunities/:id/validation-logs', (req, res) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid opportunity id'); if (!db.getOpportunityById(id)) return res.status(404).json({ error: 'opportunity_not_found' }); db.expireExperiments(); res.json(db.getOpportunityValidationLogs(id)); });
app.post('/api/opportunities/:id/validation-logs', (req, res) => { const id = Number(req.params.id); if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid opportunity id'); if (!db.getOpportunityById(id)) return res.status(404).json({ error: 'opportunity_not_found' }); const note = String(req.body.note || '').trim(); if (!note) return badRequest(res, 'note_required'); res.status(201).json(db.addOpportunityValidationLog(id, note, req.body.outcome || '')); });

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

  const opportunity = db.getOpportunityDetail(id);
  if (!opportunity) {
    return res.status(404).json({ error: 'opportunity_not_found' });
  }

  const similar_demand = getSimilarDemandReferences([id], true).get(id) ?? null;
  res.json({ ...opportunity, similar_demand });
});

app.patch('/api/opportunities/:id/notes', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(res, 'invalid opportunity id');

  const notes = req.body?.manual_notes;
  if (typeof notes !== 'string' || notes.length > 20000) {
    return badRequest(res, '备注必须是文本，最多 20000 字符。');
  }

  const savedNotes = notes.trim() ? notes : '';
  if (!db.updateOpportunityNotes(id, savedNotes)) {
    return res.status(404).json({ error: 'opportunity_not_found' });
  }
  return res.json({ manual_notes: savedNotes });
});

app.get('/api/opportunity-blacklist', (req, res) => res.json(db.listOpportunityBlacklist()));

app.get('/api/opportunity-blacklist/hits', (req, res) => res.json(db.listOpportunityBlacklistHits()));

app.get('/api/opportunity-blacklist/:id/hits', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(res, 'invalid opportunity id');
  return res.json(db.listOpportunityBlacklistHits(id));
});

app.post('/api/opportunity-blacklist/:id/revoke', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(res, 'invalid opportunity id');
  if (!db.revokeOpportunityBlacklist(id)) return res.status(404).json({ error: 'blacklist_entry_not_found' });
  return res.json({ ok: true });
});

app.post('/api/opportunities/:id/label', async (req, res, next) => {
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
  const tag = String(req.body.reasonTag || 'other');
  if (shouldSaveReason && !['payment', 'reach', 'delivery', 'upstream', 'other'].includes(tag)) return badRequest(res, 'invalid reason tag');
  if (req.body.blacklist === true) {
    if (label !== 'rejected') return badRequest(res, 'invalid blacklist label');
    try {
      const error = await createBlacklistEntry(opportunity, reason, tag);
      if (error) return res.status(error === 'opportunity_not_found' ? 404 : 503).json({ error });
    } catch (err) { return next(err); }
  } else {
    db.updateOpportunityLabel(id, label, shouldSaveReason ? reason : undefined, tag);
  }

  res.json({ ok: true });
});

app.get('/api/stats', (req, res) => {
  res.json(db.getStats());
});

app.use((err, req, res, next) => {
  console.error('[服务] 请求失败:', err);
  res.status(500).json({ error: err.message });
});

if (require.main === module) {
  trends.startCallback(config.PORT);
  app.listen(config.PORT, () => console.log(`Opportunity Radar running at http://localhost:${config.PORT}`));
  let indexing = false;
  const refreshIndex = async () => {
    if (indexing) return;
    indexing = true;
    try { await indexHistoricalSignals(); }
    catch (err) { console.error('[信号参考索引]', err.name); }
    finally { indexing = false; }
  };
  void refreshIndex();
  setInterval(refreshIndex, 10 * 60_000).unref();
}

module.exports = app;

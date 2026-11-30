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
  analyzePost,
  getAiEndpoints,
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
  assessPaymentEvidence,
  getHardRejectKeywords,
  hardRejectOpportunity,
} = require('./opportunityRules');
const crawler = require('./crawler');
const { extractSignals, signalEndpoint } = require('./signalExtractor');
const { DAY, weekKey, clusterOptions, clusterSignals, selectEvidence, isPaymentSignal, gradeDemand } = require('./signalClusters');

const app = express();

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

db.initDb();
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

function getSelectedAiEndpoints() {
  const selectedIds = new Set(getSelectedAiEndpointIds());
  return getAiEndpoints().filter((endpoint) => selectedIds.has(endpoint.id));
}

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

function normalizeCrawlPageErrorMessage(err) {
  const message = String(err?.message || err || '');
  if (message === 'primary_page_url_conflict') return '该 URL 已被其他规则组作为主入口使用';
  if (message === 'cannot_delete_last_page') return '不能删除最后一个入口页，请先删除整个规则组';
  if (message === 'cannot_disable_last_active_page') return '不能禁用最后一个启用中的入口页';
  return message;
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
    // manual_notes 专门留给用户做长备注，不挤占 AI 结构化字段。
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

async function analyzePostWithTimeout(args, taskSignal, onEndpointSelected, timeoutMs = 60000, endpointId = undefined) {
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
    const result = await analyzePost(...args, controller.signal, onEndpointSelected, endpointId);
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

function getFallbackDueObservedUrls(source, limit) {
  const safeLimit = Math.max(0, Number(limit) || 0);
  if (safeLimit === 0) return [];
  const observationDelayHours = normalizeObservationDelayHours(source?.observation_delay_hours, 24);
  const activePageIds = getEnabledPagesForSource(source.id).map((page) => Number(page.id)).filter((id) => Number.isInteger(id) && id > 0);
  return db.getDueObservedUrlsOutsidePageIds(source.id, safeLimit, observationDelayHours, activePageIds);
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
    sendLog(res, `本次新增观察URL：\n${addedUrls.join('\n')}`);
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

function buildAiLogPayload(source, postRecord, endpoint, result, startedAt, analysisId = null) {
  const analysis = result?.analysis || null;
  const aiMeta = result?.aiMeta || {};
  return {
    source_id: source.id,
    post_id: postRecord.id,
    endpoint_id: endpoint.id,
    analysis_id: analysisId,
    post_url: postRecord.url,
    post_title: postRecord.title || '',
    ai_endpoint_index: aiMeta.endpoint_index ?? endpoint.index,
    ai_base_url_host: aiMeta.base_url_host || endpoint.baseURLHost || '',
    ai_provider: aiMeta.provider || endpoint.provider || '',
    ai_model: aiMeta.model || endpoint.model || '',
    ai_thinking_type: aiMeta.thinking_type || endpoint.thinkingType || '',
    request_type: 'analysis',
    is_valuable: analysis ? (analysis.is_valuable ? 1 : 0) : null,
    error_message: result?.error?.message || result?.error_message || '',
    status: analysis ? 'success' : (result?.status || 'ai_error'),
    duration_ms: Date.now() - startedAt,
    opportunity_count: analysis
      ? (analysis.is_valuable ? (Array.isArray(analysis.directions) ? analysis.directions.length : 1) : 0)
      : null,
  };
}

async function analyzePostAcrossEndpoints({ source, sourceType, postRecord, content, rejectedSummary, hardRejectRules, res, task, stats }) {
  const endpoints = getSelectedAiEndpoints()
    .filter((endpoint) => db.getPostAiAnalysis(postRecord.id, endpoint.id)?.status !== 'success');
  if (endpoints.length === 0) return;

  sendLog(res, `并发调用 ${endpoints.length} 个 AI 接口...`);
  const requests = endpoints.map(async (endpoint) => {
    const startedAt = Date.now();
    let selectedMeta = null;
    try {
      const result = await analyzePostWithTimeout(
        [postRecord.title, content, rejectedSummary, sourceType],
        task?.abortController?.signal,
        (meta) => { selectedMeta = meta; },
        60000,
        endpoint.id,
      );
      return { endpoint, startedAt, result: { ...result, aiMeta: result.aiMeta || selectedMeta } };
    } catch (err) {
      return {
        endpoint,
        startedAt,
        result: {
          analysis: null,
          aiMeta: selectedMeta,
          error: err,
          status: err?.code === 'AI_TIMEOUT' ? 'timeout' : 'ai_error',
        },
      };
    }
  });

  const settled = await Promise.allSettled(requests);
  for (const item of settled) {
    task?.throwIfCanceled();
    if (item.status !== 'fulfilled') continue;
    const { endpoint, startedAt, result } = item.value;
    const logPayload = buildAiLogPayload(source, postRecord, endpoint, result, startedAt);
    const analysis = result.analysis || null;
    const directions = analysis?.is_valuable
      ? (Array.isArray(analysis.directions) ? analysis.directions : [analysis])
      : [];
    const preparedDirections = directions.map((direction) => ({
      ...direction,
      ...assessPaymentEvidence(direction, content),
      score_version: 2,
      origin_type: 'system',
      source_type: analysis.source_type || sourceType,
      ai_endpoint_index: endpoint.index,
      ai_base_url_host: endpoint.baseURLHost,
      ai_provider: endpoint.provider,
      ai_model: endpoint.model,
      ai_thinking_type: endpoint.thinkingType,
      label: 'pending',
    }));
    const evaluated = preparedDirections.map((direction) => ({
      direction: { ...direction, overall_score: calculateOpportunityScore(direction) },
      keywords: [
        ...getHardRejectKeywords(direction, hardRejectRules),
        ...(direction.payment_evidence_level === 0 ? ['no_payment_evidence'] : []),
        ...(!direction.experiment_plan ? ['invalid_experiment_plan'] : []),
        ...(direction.prohibited_single_upstream ? ['prohibited_single_upstream'] : []),
      ],
    }));
    const rejectedDirections = evaluated.filter((item) => item.keywords.length > 0);

    const analysisId = db.addPostAiAnalysis({
      post_id: postRecord.id,
      endpoint_id: endpoint.id,
      ai_endpoint_index: endpoint.index,
      ai_base_url_host: endpoint.baseURLHost,
      ai_provider: endpoint.provider,
      ai_model: endpoint.model,
      ai_thinking_type: endpoint.thinkingType,
      status: logPayload.status,
      is_valuable: logPayload.is_valuable,
      error_message: logPayload.error_message,
      duration_ms: logPayload.duration_ms,
      opportunity_count: logPayload.opportunity_count,
      hard_rejected_count: rejectedDirections.length,
    });
    db.addAiRequestLog({ ...logPayload, analysis_id: analysisId });

    for (const { direction, keywords } of rejectedDirections) {
      db.addPostAiOpportunityResult({
        analysis_id: analysisId,
        post_id: postRecord.id,
        endpoint_id: endpoint.id,
        result_status: 'hard_rejected',
        direction,
        matched_keywords: keywords,
      });
      stats.hardRejected += 1;
    }

    for (const { direction } of evaluated.filter((item) => item.keywords.length === 0)) {
      const saveResult = await saveOpportunityWithVector(direction, {
        allowMerge: true,
        task,
        log: (message) => sendLog(res, `[${endpoint.provider}/${endpoint.model}] ${message}`),
      });
      db.addPostOpportunity(postRecord.id, saveResult.opportunityId);
      db.addPostAiOpportunityResult({
        analysis_id: analysisId,
        post_id: postRecord.id,
        endpoint_id: endpoint.id,
        opportunity_id: saveResult.opportunityId,
        result_status: 'accepted',
        direction,
      });
      stats.opportunities += 1;
      stats[saveResult.merged ? 'merged' : 'created'] += 1;
    }
    sendLog(res, `[${endpoint.provider}/${endpoint.model}] ${analysis ? (analysis.is_valuable ? '分析完成' : '无价值') : `失败：${logPayload.error_message || logPayload.status}`}`);
  }
}

async function analyzeDueSourcePosts(source, crawlPage, page, res, task, analyzeLimitOverride = null, options = {}) {
  const legacy = config.LEGACY_POST_OPPORTUNITIES;
  if (legacy && getSelectedAiEndpoints().length === 0) {
    throw new Error('请先在设置页至少勾选一个参与正式分析的 AI 接口');
  }
  const endpoint = legacy ? null : signalEndpoint();
  if (!legacy && !endpoint) throw new Error('信号提取端点不可用，请检查 SIGNAL_AI_ENDPOINT_ID');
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
    skipped: 0,
  };

  if (articleLimit === 0) {
    sendLog(res, `采集源"${source.name}"分析帖子上限为0，跳过分析到期帖子`);
    return stats;
  }

  sendLog(res, `第二步：分析到期帖子，从观察池取出已达到复查时间的帖子`);
  const dueItems = db.getDueObservedUrls(source.id, articleLimit, observationDelayHours, crawlPage?.id || null);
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

  const rejectedSummary = legacy ? db.getRejectedSummary() : '';

  for (let i = 0; i < newUrls.length; i += 1) {
    task?.throwIfCanceled();
    const url = newUrls[i];
    sendLog(res, `[${i + 1}/${newUrls.length}] ${url}`);
    db.markObservedUrlAnalyzeAttempt(url);

    const existingPost = db.getPostByUrl(url);
    if (existingPost && (['completed', 'legacy'].includes(existingPost.analysis_status) || (!legacy && db.hasSignalExtraction(existingPost.id)))) {
      db.markUrlsSeen([url], source.id, crawlPage?.id || null);
      db.markSeenUrlPost(url, existingPost.id);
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
      const result = db.markObservedUrlCleanEmpty(
        url,
        `清洗后内容为空（第${MAX_CLEAN_EMPTY_RETRIES}次后自动终止）`,
        MAX_CLEAN_EMPTY_RETRIES,
      );
      if (result.terminated) {
        sendLog(res, `清洗后内容连续为空（${result.attempts}次），已终止自动分析`);
      } else {
        sendLog(res, `清洗后内容为空（第${result.attempts}/${MAX_CLEAN_EMPTY_RETRIES}次），保留重试`);
      }
      continue;
    }

    sendLog(res, `正文清洗完成，长度${content.length}，正在AI分析...`);
    sendAiContentLog(res, {
      title: post.title,
      url,
      content,
    });
    {
      const postRecord = existingPost || db.addPost(source.id, url, post.title, 0, 'pending', false);
      if (!legacy) {
        let extracted;
        try {
          extracted = await extractSignals({ title: postRecord.title, content, endpoint, signal: task?.abortController?.signal });
        } catch (err) {
          task?.throwIfCanceled();
          if (task?.signalExtractionRun) task.signalExtractionRun.failed += 1;
          db.updatePostAnalysisStatus(postRecord.id, 'failed_retryable');
          db.markObservedUrlRetry(url, '信号提取失败');
          stats.skipped += 1;
          sendLog(res, `信号提取失败：${err.status || err.name}，保留观察池等待重试。`);
          continue;
        }
        task?.throwIfCanceled();
        db.savePostSignals(postRecord.id, extracted, task?.signalExtractionRun?.id);
        db.updatePostAnalysisStatus(postRecord.id, 'signals_extracted');
        db.markUrlsSeen([url], source.id, crawlPage?.id || null);
        db.markSeenUrlPost(url, postRecord.id);
        db.markObservedUrlDone(url);
        stats.processed += 1;
        sendLog(res, `保留 ${extracted.signals.length} 条信号，丢弃 ${extracted.discarded} 条，不直接判断机会。`);
        continue;
      }
      await analyzePostAcrossEndpoints({
        source,
        sourceType,
        postRecord,
        content,
        rejectedSummary,
        hardRejectRules,
        res,
        task,
        stats,
      });
      const analyses = db.getPostComparisonDetail(postRecord.id)?.analyses || [];
      const hasSuccess = analyses.some((item) => item.status === 'success');
      const valuable = analyses.some((item) => item.status === 'success' && item.opportunity_count > item.hard_rejected_count);
      if (!hasSuccess) {
        db.updatePostAnalysisStatus(postRecord.id, 'failed_retryable', false);
        db.markObservedUrlRetry(url, '全部 AI 接口分析失败，等待重试');
        stats.skipped += 1;
        sendLog(res, '全部 AI 接口分析失败，保留观察池状态等待重试');
        continue;
      }
      db.updatePostAnalysisStatus(postRecord.id, 'completed', valuable);
      db.markUrlsSeen([url], source.id, crawlPage?.id || null);
      db.markSeenUrlPost(url, postRecord.id);
      db.markObservedUrlDone(url);
      stats.processed += 1;
      if (valuable) stats.valuable += 1;
      continue;
    }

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
      // SSE 输出当前接口，便于确认设置页切换已经生效。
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
      db.markUrlsSeen([url], source.id, crawlPage?.id || null);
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
      db.markUrlsSeen([url], source.id, crawlPage?.id || null);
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

    db.markUrlsSeen([url], source.id, crawlPage?.id || null);
    db.markObservedUrlDone(url);
    stats.processed += 1;
    stats.valuable += 1;
  }

  if (legacy && stats.processed > 0) {
    const hitRate = stats.valuable / stats.processed;
    db.updateSourceAnalyzeStats(source.id, hitRate);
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
      for (const entry of profileEntries) {
        const page = entry.page;
        const dueUrl = db.getDueObservedUrls(
          source.id,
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

async function runEntriesDiscover(runEntries, sessionPage, res, task) {
  const allStats = [];
  for (const entry of runEntries) {
    task.throwIfCanceled();
    sendLog(res, `开始发现帖子：${entry.source.name} / ${entry.page.name}`);
    const stats = await discoverSourcePosts(entry.source, entry.page, sessionPage, res, task);
    allStats.push(stats);
  }
  return allStats;
}

async function runEntriesAnalyze(runEntries, sessionPage, res, task) {
  const allStats = [];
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

async function executeCrawlEntries(req, res, runEntries, mode) {
  const task = setupSse(req, res);
  if (!Array.isArray(runEntries) || runEntries.length === 0) {
    sendLog(res, '没有可执行的入口页，跳过任务');
    sendSse(res, { type: 'done', stats: { sources: [] } });
    res.end();
    return;
  }
  let session = null;
  const allStats = [];
  const unbindSessionCancel = bindSessionCancel(task, () => session);
  try {
    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');
    await runPreflight(session, buildPreflightEntries(runEntries, mode), res, task);
    if (mode === 'analyze' && !config.LEGACY_POST_OPPORTUNITIES) {
      task.signalExtractionRun = { id: db.startSignalExtractionRun(), failed: 0 };
    }
    const stats = mode === 'discover'
      ? await runEntriesDiscover(runEntries, session.page, res, task)
      : await runEntriesAnalyze(runEntries, session.page, res, task);
    allStats.push(...stats);
    finishSignalExtractionRun(task);
    await closeBrowserSession(session);
    session = null;
    appendRuntimeLog(`${mode === 'discover' ? '发现帖子' : '分析到期帖子'}完成：${JSON.stringify({ sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { sources: allStats } });
    res.end();
  } catch (err) {
    finishSignalExtractionRun(task);
    if (err instanceof TaskCanceledError || task.canceled) {
      sendLog(res, err.message);
      sendSse(res, { type: 'done', stats: { canceled: true, sources: allStats } });
      res.end();
      return;
    }
    console.error(`[${mode}] 失败:`, err);
    sendLog(res, `${mode === 'discover' ? '发现帖子' : '分析到期帖子'}失败：${err.message}`);
    appendRuntimeLog(`${mode === 'discover' ? '发现帖子' : '分析到期帖子'}完成：${JSON.stringify({ error: err.message, sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { error: err.message, sources: allStats } });
    res.end();
  } finally {
    unbindSessionCancel?.();
    if (session) {
      await closeBrowserSession(session).catch((err) => console.error('[Chrome] 关闭失败:', err));
    }
  }
}

async function executeCombinedCrawlEntries(req, res, runEntries) {
  const task = setupSse(req, res);
  if (!Array.isArray(runEntries) || runEntries.length === 0) {
    sendLog(res, '没有可执行的入口页，跳过任务');
    sendSse(res, { type: 'done', stats: { sources: [] } });
    res.end();
    return;
  }
  let session = null;
  const allStats = [];
  const unbindSessionCancel = bindSessionCancel(task, () => session);
  try {
    session = await launchBrowserSession();
    sendLog(res, '已连接Chrome');
    await runPreflight(session, buildPreflightEntries(runEntries, 'discover'), res, task);
    if (!config.LEGACY_POST_OPPORTUNITIES) task.signalExtractionRun = { id: db.startSignalExtractionRun(), failed: 0 };
    const remainingByProfileId = new Map();
    for (const entry of runEntries) {
      const profileId = Number(entry.source.id);
      if (!remainingByProfileId.has(profileId)) {
        remainingByProfileId.set(profileId, Math.max(0, Math.floor(Number(entry.source.max_pages ?? 3) || 0)));
      }
    }
    for (const entry of runEntries) {
      task.throwIfCanceled();
      sendLog(res, `开始采集：${entry.source.name} / ${entry.page.name}`);
      const profileId = Number(entry.source.id);
      const remaining = remainingByProfileId.get(profileId) ?? 0;
      const stats = await processSource(entry.source, entry.page, session.page, res, task, remaining);
      remainingByProfileId.set(profileId, Math.max(0, remaining - Number(stats.analyze?.queuedUrls || 0)));
      allStats.push(stats);
    }
    finishSignalExtractionRun(task);
    await closeBrowserSession(session);
    session = null;
    appendRuntimeLog(`采集完成：${JSON.stringify({ sources: allStats })}`);
    sendSse(res, { type: 'done', stats: { sources: allStats } });
    res.end();
  } catch (err) {
    finishSignalExtractionRun(task);
    if (err instanceof TaskCanceledError || task.canceled) {
      sendLog(res, err.message);
      sendSse(res, { type: 'done', stats: { canceled: true, sources: allStats } });
      res.end();
      return;
    }
    console.error('[combined crawl] 失败:', err);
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
}

app.get('/', (req, res) => {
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

app.post('/api/sources', (req, res) => {
  try {
    const name = requireString(req.body.name, 'name', 120);
    const url = normalizeHttpUrl(req.body.url);
    const analyzeLimit = normalizeMaxPages(req.body.analyzeLimit ?? req.body.maxPages, 3);
    const discoverPageLimit = normalizeDiscoverPageLimit(req.body.discoverPageLimit, 1);
    const sourceType = normalizeSourceType(req.body.sourceType || req.body.source_type || 'auto');
    const observationDelayHours = normalizeObservationDelayHours(req.body.observationDelayHours, 24);
    const existing = db.getSources().find((source) => source.url === url);
    let source = db.addSource(name, url, analyzeLimit, sourceType, observationDelayHours, discoverPageLimit);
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
    });
    res.json({ ok: true, profile });
  } catch (err) {
    if (err.message === 'site_not_found') return res.status(404).json({ error: err.message });
    badRequest(res, err.message);
  }
});

app.put('/api/crawl-profiles/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return badRequest(res, 'invalid profile id');
  const source = db.getSourceById(id);
  if (!source) return res.status(404).json({ error: 'profile_not_found' });
  const payload = {};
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
  const selectedIds = new Set(getSelectedAiEndpointIds());
  const endpoints = getSafeAiEndpointConfigs().map((endpoint) => ({
    ...endpoint,
    participatesInAnalysis: selectedIds.has(endpoint.id),
  }));
  res.json({
    listedCount: endpoints.length,
    configuredCount: endpoints.filter((endpoint) => endpoint.usable).length,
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
  await executeCombinedCrawlEntries(req, res, entries);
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
  await executeCombinedCrawlEntries(req, res, getAllActivePageEntries());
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

app.get('/api/opportunities', (req, res) => {
  db.expireExperiments();
  res.json(db.getOpportunities({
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

app.get('/api/experiments', (req, res) => res.json({ items: db.getExperiments(req.query.active === '1'), limit: experimentLimit }));
let clusterBusy = false;
function weeklySignalClusters() {
  const week = weekKey();
  return { week, items: db.getSignalClusters(week).map(({ signal_ids, ...item }) => ({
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
      row.vector = await encode([row.role, row.task, row.tried].filter(Boolean).join('\n'));
      db.saveSignalVector(row.id, row.vector);
    }
    const clusters = clusterSignals(signals, clusterOptions(config, now)).filter((item) => item.recent > 0);
    db.saveSignalClusters(week, clusters);
    return res.json(weeklySignalClusters());
  } catch (err) { return next(err); }
  finally { clusterBusy = false; }
});

app.post('/api/signal-clusters/synthesize', async (req, res, next) => {
  if (clusterBusy) return res.status(409).json({ error: 'cluster_job_running' });
  const week = weekKey();
  const topN = Math.max(0, Math.floor(config.SIGNAL_CLUSTER_TOP_N));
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
    const rejectedSummary = db.getRejectedSummary();
    for (const item of targets) {
      const members = db.getSignalsByIds(item.signal_ids);
      if (members.length !== item.signal_ids.length || gradeDemand(members, grading) !== item.grade || !db.claimSignalCluster(week, item.anchor)) continue;
      try {
        const evidence = selectEvidence(members);
        const sellers = db.getSignalsByIds(item.seller_signal_ids || []).filter((row) => row.side === 'seller').slice(0, 5);
        const content = [...evidence, ...sellers].map(({ post_id, type, side, role, task, severity, tried, quote }) => ({ post_id, type, side, role, task, severity, tried, quote }));
        const response = await analyzePost(`${item.role}：${item.task}`, content, rejectedSummary, 'unknown', undefined, undefined, endpoint.id, { cluster: true, grade: item.grade });
        if (!response.analysis) { db.finishSignalCluster(week, item.anchor, 'failed'); continue; }
        const direction = response.analysis;
        const painQuote = direction.pain_evidence_quote;
        direction.pain_evidence_quote = painQuote && evidence.some((row) => row.quote.includes(painQuote)) ? painQuote : '';
        if (direction.verdict.decision === 'drop') { db.finishSignalCluster(week, item.anchor, 'no_opportunity', null, [], direction.verdict); continue; }
        const payment = item.grade === 'B' ? { payment_evidence_level: 0, payment_evidence_quote: '' }
          : evidence.filter(isPaymentSignal).filter((row) => row.quote.includes(direction.payment_evidence_quote))
            .map((row) => assessPaymentEvidence(direction, row.quote)).find((row) => row.payment_evidence_level > 0);
        const keywords = getHardRejectKeywords(direction, rules);
        const plan = direction.experiment_plan;
        const paymentTest = plan && /付费|付款|下单|预购|订金|定金|支付|预付|购买|订购|预订|买单|付钱|愿意花钱|\b(?:pay|paid|payment|purchase|preorder|deposit)\b/i.test(plan.pass_criteria);
        if (!payment || !plan || (item.grade === 'B' && !paymentTest) || direction.prohibited_single_upstream || keywords.length) {
          db.finishSignalCluster(week, item.anchor, 'filtered'); continue;
        }
        const { need, pain_intensity, pain_evidence_quote, frequency, current_workaround, why_hard, unknowns, verdict } = direction;
        const opportunity = { ...direction, ...payment, origin_type: 'system', source_type: 'unknown', score_version: 3,
          overall_score: item.score, target_user: item.role, pain_point: need,
          demand_brief: { grade: item.grade, need, pain_intensity, pain_evidence_quote, frequency, current_workaround, why_hard, unknowns, verdict },
          ai_endpoint_index: endpoint.index, ai_provider: endpoint.provider, ai_model: endpoint.model,
          ai_base_url_host: endpoint.baseURLHost, ai_thinking_type: endpoint.thinkingType };
        const { opportunityId } = await saveOpportunityWithVector(opportunity);
        db.finishSignalCluster(week, item.anchor, 'accepted', opportunityId, [...evidence, ...sellers], verdict);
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
  const tag = String(req.body.reasonTag || 'other');
  if (shouldSaveReason && !['payment', 'reach', 'delivery', 'upstream', 'other'].includes(tag)) return badRequest(res, 'invalid reason tag');
  db.updateOpportunityLabel(id, label, shouldSaveReason ? reason : undefined, tag);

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
  app.listen(config.PORT, () => console.log(`Opportunity Radar running at http://localhost:${config.PORT}`));
}

module.exports = app;

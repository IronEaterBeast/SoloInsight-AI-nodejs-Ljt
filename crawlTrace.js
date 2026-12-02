const { STATUS_CODES } = require('node:http');
const { performance } = require('node:perf_hooks');

const LINE_LIMIT = 800;
const POST_LIMIT = 8000;
const ms = (start) => `${Math.round(performance.now() - start)} ms`;
const levelNames = { info: '信息', warning: '警告', error: '错误' };

function cleanLogText(value, secrets = []) {
  let text = String(value ?? '');
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(secret, '[已脱敏]');
  }
  return text.replace(/\bhttps?:\/\/[^\s<>"']+/gi, (url) => {
    try { const parsed = new URL(url); return parsed.origin + parsed.pathname; }
    catch { return '[无效 URL]'; }
  }).replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [已脱敏]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
}

function formatLogEvent(message, { level = 'info', block, start, secrets } = {}) {
  const timestamp = new Date().toISOString();
  const prefix = `[${timestamp}] [${levelNames[level]}]${block ? ` [帖子块 ${block}]` : ''} `;
  const text = cleanLogText(message, secrets);
  const room = LINE_LIMIT - prefix.length;
  return { type: 'log', level, block, start, message: prefix + (text.length > room ? text.slice(0, room - 1) + '…' : text) };
}

// Provider and browser exceptions may echo headers, prompts or responses. Use a closed set of summaries.
function failureSummary(err, kind, fallback = '操作失败') {
  const status = Number(err?.status ?? err?.statusCode);
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    return `HTTP ${status} ${STATUS_CODES[status] || 'Unknown Status'}，接口请求失败`;
  }
  const summaries = {
    APIConnectionTimeoutError: '接口连接超时', APIConnectionError: '无法连接接口',
    APIUserAbortError: '接口请求已取消', TimeoutError: '等待页面或接口超时',
    '打开文章页超时': '等待文章页超时', TaskCanceledError: '采集任务已取消', invalid_signal_response: '信号返回缺少有效的 signals 数组',
    empty_response: '接口返回空内容', parse_error: '无法解析接口返回的 JSON',
    format_error: '接口响应结构不符合简报格式', config_error: 'AI 端点配置不可用',
  };
  const type = [kind, err?.message, err?.constructor?.name, err?.name].find((key) => Object.hasOwn(summaries, key));
  if (type) return `${type === '打开文章页超时' ? 'TimeoutError' : type}，${summaries[type]}`;
  const browserCode = /^page\.goto: (net::ERR_[A-Z_]+)\b/.exec(err?.message || '')?.[1];
  if (browserCode) return `${browserCode}，页面导航失败`;
  const sqliteCode = /^SQLITE_[A-Z0-9_]+$/.test(err?.code || '') ? err.code : null;
  return `${sqliteCode || 'Error'}，${fallback}`;
}

function tokenUsage(usage) {
  const valid = (value) => Number.isSafeInteger(value) && value >= 0;
  const prompt = valid(usage?.prompt_tokens) ? usage.prompt_tokens : null;
  const completion = valid(usage?.completion_tokens) ? usage.completion_tokens : null;
  const total = valid(usage?.total_tokens) ? usage.total_tokens : prompt != null && completion != null ? prompt + completion : null;
  return { prompt, completion, total };
}

function createCrawlTrace(emit, startedAt = Date.now(), { runId, secrets } = {}) {
  let processed = 0, tokens = 0, missingUsage = 0;
  const models = new Map();
  const outcomes = { accepted: 0, digest: 0, blacklisted: 0, weak: 0, hardRejected: 0, failed: 0, skipped: 0 };
  return {
    post() {
      const sequence = ++processed;
      const block = runId ? `${runId}/${sequence}` : String(sequence);
      const started = performance.now();
      let length = 0, truncated = false;
      const write = (message, level, start = false, final = false) => {
        const event = formatLogEvent(message, { level, block, start, secrets });
        if (!final && length + event.message.length + 1 > POST_LIMIT - 2 * LINE_LIMIT - 2) {
          if (!truncated) { truncated = true; write('已达到单篇日志上限，后续过程行省略。', 'warning', false, true); }
          return;
        }
        length += event.message.length + 1;
        emit(event);
      };
      return {
        open: ({ id, title, source, url }) => write(`帖子 ID ${id ?? '未分配'} · ${cleanLogText(title || '未知标题', secrets).slice(0, 230)} · 来源 ${cleanLogText(source || '未知来源', secrets).slice(0, 160)} · ${url || ''}`, 'info', true),
        log: (message, level = 'info') => write(message, level),
        aiCall: (model) => models.set(model, (models.get(model) || 0) + 1),
        aiUsage: (usage) => { if (usage.total == null) missingUsage++; else tokens += usage.total; },
        finish(status, { digestAdded = false, keywords, opportunityId, references } = {}) {
          const failed = ['failed', 'extraction_failed', 'brief_unavailable'].includes(status);
          if (failed) outcomes.failed++;
          if (digestAdded) outcomes.digest++;
          if (['accepted', 'blacklisted', 'weak'].includes(status)) outcomes[status]++;
          if (keywords?.length) outcomes.hardRejected++;
          if (!failed && status !== 'accepted' && !digestAdded) outcomes.skipped++;
          const result = status === 'accepted' ? `入收件箱 · 机会 #${opportunityId} · 相似需求参考 ${references ?? '不可用'}`
            : [failed ? '失败' : digestAdded ? '进动态' : '跳过', failed && digestAdded ? '已进动态' : '',
              ({ blacklisted: '黑名单拦截', weak: '弱信号', filtered: keywords?.length ? '硬过滤' : '简报校验未通过',
                no_opportunity: '简报判定无机会', already_attempted: '已处理', canceled: '任务取消' })[status]].filter(Boolean).join(' · ');
          write(`最终结论：${result} · 总用时 ${ms(started)}`, failed ? 'error' : 'info', false, true);
        },
      };
    },
    summary() {
      const calls = [...models.values()].reduce((sum, count) => sum + count, 0);
      emit(formatLogEvent(`本轮日志汇总：处理 ${processed} 篇 · 入收件箱 ${outcomes.accepted} · 动态 ${outcomes.digest} · 黑名单拦截 ${outcomes.blacklisted} · 弱信号跳过 ${outcomes.weak} · 硬过滤 ${outcomes.hardRejected} · 跳过 ${outcomes.skipped} · 失败 ${outcomes.failed} · 总耗时 ${Date.now() - startedAt} ms · 总 token 用量 ${tokens}（已报告；${missingUsage} 次未报告） · 模型调用 ${calls} 次`));
      for (const [model, count] of models) emit(formatLogEvent(`本轮模型调用：${model} · ${count} 次`, { secrets }));
    },
  };
}

module.exports = { LINE_LIMIT, POST_LIMIT, cleanLogText, formatLogEvent, createCrawlTrace, failureSummary, tokenUsage, ms, performance };

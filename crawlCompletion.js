const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { promisify } = require('node:util');

const actions = { none: '不操作', hibernate: '休眠', sleep: '睡眠' };
const validAction = (action) => typeof action === 'string' && Object.hasOwn(actions, action);

async function executeWindowsPowerAction(action) {
  if (action !== 'hibernate' && action !== 'sleep') throw new Error('无效的电源动作');
  if (process.platform !== 'win32') throw new Error('完成后电源动作仅支持 Windows');
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  try {
    await promisify(execFile)(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(__dirname, 'scripts', 'windows-power-action.ps1'), action,
    ], { windowsHide: true });
  } catch (error) {
    if (error.code === 10) throw new Error('Windows 休眠未启用或设备不支持休眠，请检查电源设置。');
    if (error.code === 11) throw new Error('Windows 未启用或不支持睡眠，请检查电源设置。');
    throw new Error(`Windows ${actions[action]}命令失败（${error.code ?? '未知错误'}），请检查电源设置和服务运行账户权限。`);
  }
}

function createCrawlCompletion({ execute = executeWindowsPowerAction, delayMs = 60_000,
  now = Date.now, schedule = setTimeout, clear = clearTimeout } = {}) {
  let action = 'none';
  let running = false;
  let power = null;
  let timer;
  const snapshot = () => ({ action, running, power: power && { ...power } });

  function cancel(id, message = '已取消本次电源动作。') {
    if (!power || power.id !== id || power.status !== 'pending') return false;
    clear(timer);
    power = { ...power, status: 'canceled', message };
    return true;
  }

  return {
    snapshot,
    setAction(value) {
      if (!validAction(value)) throw new Error('无效的完成后动作');
      action = value;
      return snapshot();
    },
    start() {
      if (running || power?.status === 'executing') return false;
      cancel(power?.id, '开始新任务，已取消上一次电源动作。');
      running = true;
      return true;
    },
    finish(summary, allowPower = true) {
      if (!running) return snapshot();
      running = false;
      if (!allowPower || summary.status === 'canceled' || action === 'none') return snapshot();
      const pending = {
        id: randomUUID(), action, status: 'pending', deadline: now() + delayMs,
        result: summary.status, failed: summary.failed,
      };
      power = pending;
      timer = schedule(async () => {
        if (power !== pending) return;
        power = { ...pending, status: 'executing', message: `正在执行${actions[pending.action]}命令…` };
        try {
          await execute(pending.action);
          power = { ...pending, status: 'done', message: `已执行${actions[pending.action]}命令。` };
        } catch (err) {
          power = { ...pending, status: 'failed', message: `${actions[pending.action]}未执行：${err.message}` };
        }
      }, delayMs);
      return snapshot();
    },
    cancel,
  };
}

const crawlModeNames = {
  discover: '发现帖子', analyze: '分析到期帖子', combined: '组合采集', cycle: '一轮工作流',
};

function summarizeCrawl(mode, stats, startedAt) {
  const entries = stats.sources.flatMap((entry) => entry.mode === 'combined' ? [entry.discover, entry.analyze] : [entry]);
  const count = (field) => entries.reduce((total, entry) => total + (entry[field] || 0), 0);
  const failed = count('failed') + (stats.error ? 1 : 0);
  return {
    title: crawlModeNames[mode],
    status: stats.canceled ? 'canceled' : stats.error ? 'failed' : failed ? 'partial' : 'success',
    discovered: count('observedAdded'),
    analyzed: count('processed'),
    blacklistBlocked: count('blacklistBlocked'),
    failed,
    durationMs: Date.now() - startedAt,
  };
}

module.exports = { summarizeCrawl, crawlModeNames, createCrawlCompletion, executeWindowsPowerAction, validAction };

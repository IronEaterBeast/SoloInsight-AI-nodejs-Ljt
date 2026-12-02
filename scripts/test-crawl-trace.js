const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createCrawlTrace, LINE_LIMIT, POST_LIMIT } = require('../crawlTrace');

const key = 'fixture-key-must-never-appear';
const body = '这几个字是禁止出现在日志里的正文。';
const quote = '每周都得花两小时核对平台账单。';
const signal = { type: 'pain', role: '网店店主', task: '核对平台账单', quote, side: 'buyer', severity: 2 };
const okUsage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
const brief = {
  need: '网店店主核对平台账单', pain_intensity: 4, pain_evidence_quote: quote,
  verdict: { decision: 'validate', reason: body },
  experiment_plan: { hypothesis: '有人付费', action: '邀请店主', pass_criteria: '一笔付费订单', stop_condition: '无订单', days: 1, budget: 0 },
};

test('采集 SSE 与落盘内容相同，全流程字段完整且无密钥或正文', async (t) => {
  const calls = [];
  const provider = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { model, messages } = JSON.parse(raw);
    const input = messages.at(-1).content;
    calls.push(model);
    res.setHeader('Content-Type', 'application/json');
    if (input.includes('请求失败帖')) {
      res.writeHead(429);
      res.end(JSON.stringify({ error: { message: [key, body, 'Authorization'].join(' ') } }));
      return;
    }
    let reply, usage = okUsage;
    if (model === 'brief-model') {
      reply = input.includes('简报解析失败帖') ? `${body} Bearer ${key}` : input.includes('简报空响应帖') ? '' : JSON.stringify(input.includes('硬过滤帖') ? { ...brief,
        need: '网店自动抢购', experiment_plan: { ...brief.experiment_plan, pass_criteria: '有人点击' }, pain_evidence_quote: '' } : brief);
    } else {
      const isWeak = input.includes('弱信号帖');
      const isBlacklisted = input.includes('黑名单帖');
      if (isWeak) usage = undefined;
      reply = JSON.stringify({ signals: isWeak ? [{ ...signal, severity: 1 }]
        : isBlacklisted ? [{ ...signal, task: '统计退货损失' }]
        : [signal, { ...signal, quote: '一段原文没有的引文' }, { ...signal, role: '不合规？' }, { ...signal, task: '' }, signal],
      digest: isWeak || isBlacklisted ? { worth_reading: true, summary: '平台更新了账单功能', quote }
        : { worth_reading: true, summary: '无有效引文', quote: '一段原文没有的引文' } });
    }
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage }));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => provider.close());
  process.env.DB_PATH = ':memory:';
  process.env.AI_ENDPOINTS = JSON.stringify(['signal', 'brief'].map((id) => ({ id, provider: id === 'brief' ? id : '测试端点', model: id + '-model',
    apiKey: key, baseURL: 'http://127.0.0.1:' + provider.address().port + '/v1' })));
  process.env.SIGNAL_AI_ENDPOINT_ID = 'signal';
  process.env.SIGNAL_SYNTHESIS_ENDPOINT_ID = 'brief';
  require('../vectorizer').encode = async (text) => text.includes('统计退货损失') ? [0, 1] : [1, 0];
  const crawler = require('../crawler');
  const localPage = { goto: async () => {} };
  crawler.launchBrowser = async () => ({ browser: {}, page: localPage });
  crawler.closeBrowser = async () => {};
  const titles = ['收件箱帖', '弱信号帖', '黑名单帖', '硬过滤帖', '请求失败帖', '简报空响应帖', '简报解析失败帖', '抓取失败帖'];
  crawler.crawlPostPage = async (_page, url) => {
    const title = titles[Number(new URL(url).pathname.slice(1))];
    return title === '抓取失败帖' ? { title, httpStatus: 503 } : { title, rawContent: '<article><p>' + body + quote + '</p></article>' };
  };
  const diagnosticRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'soloinsight-trace-'));
  t.after(() => fs.rmSync(diagnosticRoot, { recursive: true }));
  const diagnostics = require('../aiResponseDiagnostics');
  const saveDiagnostic = diagnostics.saveAiResponseDiagnostic;
  const diagnosticPaths = [];
  t.mock.method(diagnostics, 'saveAiResponseDiagnostic', (raw, endpoint) => {
    const diagnosticPath = saveDiagnostic(raw, endpoint, diagnosticRoot);
    diagnosticPaths.push(diagnosticPath);
    return diagnosticPath;
  });
  const saved = [];
  const append = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (path, line, ...rest) => {
    if (String(path).includes('runtime-logs-delete-periodically')) saved.push(line.trimEnd());
    else append(path, line, ...rest);
  });
  const app = require('../server');
  const db = require('../db');
  db.addHardRejectRule('自动抢购', '测试');
  const appServer = app.listen(0, '127.0.0.1');
  await once(appServer, 'listening');
  t.after(() => appServer.close());
  const base = 'http://127.0.0.1:' + appServer.address().port;
  const site = db.createCrawlSite({ name: '测试站点', base_url: base });
  const source = db.createProfile(site.id, { name: '日志测试来源', url: base, analyzeLimit: titles.length, observationDelayHours: 0 });
  const urls = titles.map((_, index) => base + '/' + index + '?secret=' + key);
  db.addObservedUrls(source.id, urls, db.listEnabledPagesBySourceId(source.id)[0].id);
  const seed = db.addPost(source.id, base + '/seed', '旧黑名单来源', 0, 'pending', false);
  db.savePostSignals(seed.id, { model: 'seed', signals: [{ ...signal, task: '统计退货损失', alternative: 'unknown' }], discarded: 0 });
  const seedRows = db.getSignalCorpus(0, { postId: seed.id });
  const seedId = db.addSinglePostOpportunity({ title: '旧黑名单条目', overall_score: 4 }, seedRows, [0, 1]);
  assert.equal(await require('../opportunityBlacklist').createBlacklistEntry(db.getOpportunityById(seedId), '测试', '', async () => [0, 1]), null);

  const sse = await fetch(base + '/api/crawl/all/analyze', { method: 'POST' });
  assert.equal(sse.status, 200);
  const events = [], decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of sse.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop();
    for (const chunk of chunks) {
      const line = chunk.split('\n').find((row) => row.startsWith('data: '));
      if (!line) continue;
      const event = JSON.parse(line.slice(6));
      events.push(event);
      if (event.type === 'paused_preflight') {
        const confirmed = await fetch(base + '/api/preflight/' + event.taskId + '/continue', { method: 'POST' });
        assert.equal(confirmed.status, 200);
      }
    }
  }
  const logs = events.filter((event) => event.type === 'log');
  assert.deepEqual(saved, logs.map((event) => event.message));
  const text = saved.join('\n');
  for (const secret of [key, body, quote, 'Authorization', 'secret=']) assert.ok(!text.includes(secret));
  assert.equal(events.some((event) => event.type === 'ai_content'), false);
  assert.equal(diagnosticPaths.length, 1);
  assert.ok(diagnosticPaths[0] && text.includes(diagnosticPaths[0]));
  assert.equal(fs.readFileSync(path.join(diagnosticRoot, diagnosticPaths[0]), 'utf8'), `${body} Bearer [REDACTED]`);
  assert.ok(!text.includes('brief（brief）'));
  assert.equal(logs.filter((event) => event.start).length, titles.length);
  for (const [index, title] of titles.entries()) {
    const header = logs.find((event) => event.start && event.message.includes(title));
    assert.match(header.message, /帖子 ID (?:\d+|未分配).*来源 日志测试来源/);
    assert.equal(header.message.includes('/' + index), true);
    const block = logs.filter((event) => event.block === header.block);
    assert.equal(block[0], header);
    assert.match(block.at(-1).message, /最终结论.*总用时 \d+ ms/);
  }
  for (const pattern of [
    /抓取正文 · \d+ ms · 原始 HTML \d+ 字符/, /清洗正文 · \d+ ms · 送入信号提取的 HTML \d+ 字符/,
    /信号提取 · \d+ ms · 模型 signal-model · 端点 测试端点（signal） · token 输入 12 \/ 输出 8 \/ 总计 20/,
    /保留 1 · 丢弃 4（引文不在原文 1、标签格式不合规 1、缺字段 1、重复 1） · 买方信号 1 · 最高买方强度 2 · 付费信号 0/,
    /动态摘要 · \d+ ms · 入库/, /动态摘要 · \d+ ms · 丢弃（引文无效或不在原文）/,
    /黑名单比对（简报前） · \d+ ms · 未命中 · 最高相似度 0\.0000/,
    /黑名单比对（简报前） · \d+ ms · 命中条目 #\d+ · 相似度 1\.0000/,
    /需求简报 · \d+ ms · 模型 brief-model.*目标 B 级/, /跳过，买方信号强度均低于 2/,
    /证据检查 · \d+ ms · 判定为 B 级 · 痛点引文缺失/, /实验检查 · \d+ ms.*通过标准未检验付费意愿/,
    /硬过滤检查 · \d+ ms.*关键词命中 自动抢购/, /最终结论：入收件箱 · 机会 #\d+ · 相似需求参考 \d+/,
    /最终结论：进动态/, /最终结论：跳过 · 硬过滤/, /最终结论：失败/,
    /\[错误\].*模型 signal-model.*HTTP 429 Too Many Requests.*可重试：否/,
    /\[错误\].*模型 brief-model.*empty_response.*可重试：否/,
    /\[错误\].*模型 brief-model · 端点 brief · .*parse_error.*诊断文件/,
    /\[错误\].*HTTP 503 Service Unavailable.*可重试：是/,
    /处理 8 篇 · 入收件箱 1 · 动态 2 · 黑名单拦截 1 · 弱信号跳过 1 · 硬过滤 1 · 跳过 1 · 失败 4 · 总耗时 \d+ ms · 总 token 用量 180（已报告；2 次未报告） · 模型调用 11 次/,
    /本轮模型调用：signal-model · 7 次/, /本轮模型调用：brief-model · 4 次/,
  ]) assert.match(text, pattern);
  assert.equal(calls.length, 11);
  assert.ok(events.some((event) => event.type === 'done'));
});

test('日志截断保留开头和最终结论，脱敏发生在截断之前', () => {
  const logs = [];
  const trace = createCrawlTrace((event) => logs.push(event.message), Date.now(), { secrets: [key] }).post();
  trace.open({ id: 1, title: '测试' + key, source: '测试源', url: 'https://test.invalid/path?token=' + key });
  for (let index = 0; index < 30; index++) trace.log(key + '很长'.repeat(500));
  trace.finish('accepted', { opportunityId: 2, references: 3 });
  assert.ok(logs.every((line) => line.length <= LINE_LIMIT));
  assert.ok(logs.join('\n').length <= POST_LIMIT);
  assert.equal(logs.filter((line) => line.includes('达到单篇日志上限')).length, 1);
  assert.match(logs.at(-1), /最终结论：入收件箱 · 机会 #2 · 相似需求参考 3/);
  assert.doesNotMatch(logs.join('\n'), new RegExp(key + '|token='));
});

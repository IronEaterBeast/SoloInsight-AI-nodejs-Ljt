const db = require('./db');
const { extractSignals } = require('./signalExtractor');
const { isPaymentSignal } = require('./signalClusters');
const { indexSignal } = require('./signalReferences');
const { encode, buildOpportunityVectorText } = require('./vectorizer');
const { selectBriefTrigger, matchBlacklistBeforeBrief, matchBlacklistAfterBrief } = require('./opportunityBlacklist');
const { requestDemandBrief, evaluateDemandBrief } = require('./demandBrief');
const { failureSummary, tokenUsage, ms, performance } = require('./crawlTrace');

function observeAi(stage, endpoint, log, trace) {
  const started = performance.now();
  const { provider, id, model } = endpoint;
  const endpointLabel = provider && id && provider !== id ? `${provider}（${id}）` : provider || id || '未知';
  const route = `模型 ${model} · 端点 ${endpointLabel}`;
  let called = false;
  let usage = tokenUsage();
  return {
    onCall(model) { called = true; trace?.aiCall(model); },
    onUsage(raw) { usage = tokenUsage(raw); },
    finish({ error, status, grade, diagnosticPath = error?.diagnosticPath } = {}) {
      if (called) trace?.aiUsage(usage);
      const usageLine = `token 输入 ${usage.prompt ?? '未提供'} / 输出 ${usage.completion ?? '未提供'} / 总计 ${usage.total ?? '未提供'}`;
      const detail = error || status ? ` · ${failureSummary(error, status, '请求或处理异常')}${diagnosticPath ? ` · 诊断文件 ${diagnosticPath}` : ''} · 可重试：否（现有流程单次尝试）` : '';
      log(`${stage} · ${ms(started)} · ${route}${grade ? ` · 目标 ${grade} 级` : ''} · ${usageLine}${detail}`, detail ? 'error' : 'info');
    },
  };
}

async function intakeSinglePost({ post, content, endpoint, briefEndpoint, rules, sourceType, task,
  log = () => {}, trace, extract = extractSignals, requestBrief = requestDemandBrief, embed = encode }) {
  task?.throwIfCanceled();
  // Claim before the first HTTP request. A failed or interrupted request is not replayed.
  const claimStarted = performance.now();
  if (!db.claimPostSignalExtraction(post.id)) {
    log(`信号提取 · ${ms(claimStarted)} · 跳过，已有提取尝试记录`);
    return { status: 'already_attempted' };
  }

  const signal = task?.abortController?.signal;
  const extraction = observeAi('信号提取', endpoint, log, trace);
  let extracted, validation;
  try {
    extracted = await extract({ title: post.title, content, endpoint, signal,
      onCall: extraction.onCall, onUsage: extraction.onUsage, onValidation: (details) => { validation = details; } });
    task?.throwIfCanceled();
    db.savePostSignals(post.id, extracted, task?.signalExtractionRun?.id);
    db.updatePostAnalysisStatus(post.id, 'signals_extracted', false);
  } catch (err) {
    extraction.finish({ error: err });
    db.updatePostAnalysisStatus(post.id, 'signal_extract_failed', false);
    if (task?.signalExtractionRun) task.signalExtractionRun.failed++;
    task?.throwIfCanceled();
    return { status: 'extraction_failed' };
  }
  extraction.finish();

  const result = await processPostSignals({ post, briefEndpoint, rules, sourceType, task, log, trace, requestBrief, embed, signal,
    discarded: extracted.discarded, reasons: validation?.reasons });
  const digestStarted = performance.now();
  let digestResult = `丢弃（${validation?.digestReason || (extracted.digestDiscarded ? '摘要校验失败' : '未返回摘要')}）`;
  let digestLevel = extracted.digestDiscarded ? 'warning' : 'info';
  if (extracted.digest && result.status === 'accepted') digestResult = '丢弃（帖子已入收件箱）';
  if (extracted.digest && result.status !== 'accepted') {
    task?.throwIfCanceled();
    try {
      const added = db.addPostDigest(post.id, extracted.digest);
      if (added && trace) trace.digestAdded = true;
      digestResult = added ? '入库（进动态）' : '丢弃（已存在摘要或已关联机会）';
    } catch (err) {
      digestLevel = 'error';
      digestResult = `写入失败 · ${failureSummary(err, null, '动态摘要数据库写入失败')} · 模型/端点：不适用 · 可重试：否`;
    }
  }
  log(`动态摘要 · ${ms(digestStarted)} · ${digestResult}`, digestLevel);
  return result;
}

async function processPostSignals({ post, briefEndpoint, rules, sourceType, task, log, trace, requestBrief, embed, signal, discarded, reasons }) {
  const started = performance.now();
  const evidence = db.getSignalCorpus(0, { postId: post.id });
  const buyers = evidence.filter((row) => row.side === 'buyer');
  const reasonText = Object.entries(reasons || {}).map(([reason, count]) => `${reason} ${count}`).join('、');
  log(`信号校验 · ${ms(started)} · 保留 ${evidence.length} · 丢弃 ${discarded}${reasonText ? `（${reasonText}）` : ''} · 买方信号 ${buyers.length} · 最高买方强度 ${buyers.length ? Math.max(...buyers.map((row) => row.severity)) : '无'} · 付费信号 ${buyers.filter(isPaymentSignal).length}`);
  const indexingStarted = performance.now();
  let indexed = 0;
  for (const row of evidence) {
    task?.throwIfCanceled();
    try { row.vector = await indexSignal(row, embed); if (row.vector) indexed++; }
    catch (err) { log(`本地信号向量 · ${ms(indexingStarted)} · ${failureSummary(err, null, '向量生成暂不可用')}，继续单帖判定`, 'warning'); break; }
  }
  log(`本地信号向量 · ${ms(indexingStarted)} · 可用 ${indexed}/${evidence.length}`);

  const triggerStarted = performance.now();
  const trigger = selectBriefTrigger(evidence);
  if (!trigger) {
    const reason = buyers.length ? '买方信号强度均低于 2 且无付费信号' : '无买方信号';
    log(`需求简报 · ${ms(triggerStarted)} · 跳过，${reason}`);
    return { status: 'weak' };
  }
  task?.throwIfCanceled();
  const recordBlocked = () => {
    db.updatePostAnalysisStatus(post.id, 'blacklisted', false);
    return { status: 'blacklisted', reason: '黑名单' };
  };
  const matchLine = (stage, start) => ({ hit, highest, reason }) => {
    const similarity = (score) => Number.isFinite(score) ? score.toFixed(4) : '无';
    const result = hit ? `命中条目 #${hit.opportunityId} · 相似度 ${similarity(hit.similarity)}`
      : `未命中 · 最高相似度 ${similarity(highest)}${highest == null && reason ? `（${reason}）` : ''}`;
    log(`黑名单比对（${stage}） · ${ms(start)} · ${result}`, hit ? 'warning' : 'info');
  };
  const beforeStarted = performance.now();
  if (await matchBlacklistBeforeBrief({ post, trigger, evidence, embed, task, onMatch: matchLine('简报前', beforeStarted) })) {
    log(`需求简报 · ${ms(triggerStarted)} · 跳过，简报前黑名单命中`);
    return recordBlocked();
  }
  if (!briefEndpoint) {
    log(`需求简报 · ${ms(triggerStarted)} · 跳过 · config_error，简报端点不可用 · 模型/端点：未配置 · 可重试：否`, 'error');
    return { status: 'brief_unavailable' };
  }
  task?.throwIfCanceled();
  const grade = isPaymentSignal(trigger) ? 'A' : 'B';
  const brief = observeAi('需求简报', briefEndpoint, log, trace);
  let returned;
  try {
    returned = await requestBrief({ title: post.title, evidence, grade, endpoint: briefEndpoint, signal, singlePost: true,
      onCall: brief.onCall, onUsage: brief.onUsage });
  } catch (err) {
    brief.finish({ error: err, grade });
    task?.throwIfCanceled();
    return { status: 'failed' };
  }
  brief.finish({ error: returned.error, status: returned.analysis ? null : returned.status || 'format_error', diagnosticPath: returned.diagnosticPath, grade });
  const checksStarted = performance.now();
  let checks;
  let result;
  try {
    result = evaluateDemandBrief(returned.analysis, evidence, { grade, endpoint: briefEndpoint, rules, role: trigger.role,
      sourceType, singlePost: true, onChecks: (details) => { checks = details; } });
  } catch (err) {
    task?.throwIfCanceled();
    log(`简报检查 · ${ms(checksStarted)} · ${failureSummary(err, null, '简报检查失败')} · 模型 ${briefEndpoint.model} · 端点 ${briefEndpoint.id} · 可重试：否`, 'error');
    return { status: 'failed' };
  }
  task?.throwIfCanceled();
  if (checks) {
    const { grade: finalGrade, painQuote, paymentQuote, plan, paymentTest, prohibited, keywords } = checks;
    const check = (label, detail, warn) => log(`${label} · ${ms(checksStarted)} · ${detail}`, warn ? 'warning' : 'info');
    check('证据检查', `判定为 ${finalGrade} 级${finalGrade !== grade ? '（付费引文未通过，按强买方信号降级）' : ''} · 痛点引文${painQuote ? '通过' : '缺失或未匹配买方引文，留空'} · 付费引文${grade !== 'A' ? '不适用' : paymentQuote ? '通过' : '缺失或未匹配付费信号'}`, !painQuote || (grade === 'A' && !paymentQuote));
    check('实验检查', `实验计划${plan ? '通过' : '缺失或不完整'} · B 级付费验证${finalGrade !== 'B' ? '不适用' : paymentTest ? '通过' : '通过标准未检验付费意愿'}`, !plan || (finalGrade === 'B' && !paymentTest));
    check('硬过滤检查', `单一上游限制${prohibited ? '未通过' : '通过'} · 关键词${keywords.length ? `命中 ${keywords.join('、')}` : '未命中'}`, prohibited || keywords.length);
  } else if (result.status === 'no_opportunity') {
    log(`简报检查 · ${ms(checksStarted)} · 模型判定无机会，跳过证据、实验和硬过滤检查`);
  }
  if (!result.opportunity) return result;
  let vector;
  const afterStarted = performance.now();
  const reportAfter = matchLine('简报后', afterStarted);
  if (db.hasActiveLegacyOpportunityBlacklist()) {
    try { vector = await embed(buildOpportunityVectorText(result.opportunity)); }
    catch (err) { log(`本地机会向量 · ${ms(afterStarted)} · ${failureSummary(err, null, '向量生成暂不可用')}`, 'warning'); }
    task?.throwIfCanceled();
    if (matchBlacklistAfterBrief(post, vector, reportAfter)) return recordBlocked();
  } else {
    reportAfter({ reason: '无需要简报后比对的旧版条目' });
  }
  const saveStarted = performance.now();
  const opportunityId = db.addSinglePostOpportunity(result.opportunity, evidence, vector);
  log(`机会入库 · ${ms(saveStarted)} · ${result.opportunity.demand_brief.grade} 级 · 机会 #${opportunityId}`);
  return { status: 'accepted', opportunityId };
}

module.exports = { intakeSinglePost };

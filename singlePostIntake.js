const db = require('./db');
const { extractSignals } = require('./signalExtractor');
const { isPaymentSignal } = require('./signalClusters');
const { indexSignal } = require('./signalReferences');
const { encode, buildOpportunityVectorText } = require('./vectorizer');
const { recordBlacklistMatch } = require('./opportunityBlacklist');
const { isStrongBuyer, requestDemandBrief, evaluateDemandBrief } = require('./demandBrief');

async function intakeSinglePost({ post, content, endpoint, briefEndpoint, rules, sourceType, task,
  log = () => {}, extract = extractSignals, requestBrief = requestDemandBrief, embed = encode }) {
  task?.throwIfCanceled();
  // Claim before the first HTTP request. A failed or interrupted request is not replayed.
  if (!db.claimPostSignalExtraction(post.id)) return { status: 'already_attempted' };

  const signal = task?.abortController?.signal;
  let extracted;
  try {
    extracted = await extract({ title: post.title, content, endpoint, signal });
    task?.throwIfCanceled();
    db.savePostSignals(post.id, extracted, task?.signalExtractionRun?.id);
    db.updatePostAnalysisStatus(post.id, 'signals_extracted', false);
  } catch (err) {
    db.updatePostAnalysisStatus(post.id, 'signal_extract_failed', false);
    if (task?.signalExtractionRun) task.signalExtractionRun.failed++;
    task?.throwIfCanceled();
    log(`信号提取失败：${err.status || err.name}；不重复请求。`);
    return { status: 'extraction_failed' };
  }

  if (extracted.digestDiscarded) log('动态摘要校验失败，已丢弃。');
  const result = await processPostSignals({ post, briefEndpoint, rules, sourceType, task, log, requestBrief, embed, signal, discarded: extracted.discarded });
  if (extracted.digest && result.status !== 'accepted') {
    task?.throwIfCanceled();
    try {
      if (db.addPostDigest(post.id, extracted.digest)) log('帖子摘要已加入动态。');
    } catch (err) {
      log(`动态摘要写入失败：${err.code || err.name}。`);
    }
  }
  return result;
}

async function processPostSignals({ post, briefEndpoint, rules, sourceType, task, log, requestBrief, embed, signal, discarded }) {
  const evidence = db.getSignalCorpus(0, { postId: post.id });
  log(`保留 ${evidence.length} 条信号，丢弃 ${discarded} 条。`);
  for (const row of evidence) {
    task?.throwIfCanceled();
    try { row.vector = await indexSignal(row, embed); }
    catch (err) { log(`本地信号向量暂不可用：${err.name}；不影响单帖判定。`); break; }
  }

  const trigger = evidence.find(isPaymentSignal) || evidence.find(isStrongBuyer);
  if (!trigger) {
    log(evidence.some((row) => row.side === 'buyer')
      ? '买方信号强度均低于 2 且无付费信号，跳过需求简报。' : '无买方信号，跳过需求简报。');
    return { status: 'weak' };
  }
  task?.throwIfCanceled();
  const buyerVectors = evidence.filter((row) => row.side === 'buyer').map((row) => row.vector);
  const recordBlocked = () => {
    db.updatePostAnalysisStatus(post.id, 'blacklisted', false);
    log('未入收件箱，跳过原因：黑名单。');
    return { status: 'blacklisted', reason: '黑名单' };
  };
  if (recordBlacklistMatch('signal', buyerVectors)) return recordBlocked();
  if (!briefEndpoint) {
    log('需求简报端点不可用，未调用简报 AI。');
    return { status: 'brief_unavailable' };
  }
  task?.throwIfCanceled();
  const grade = isPaymentSignal(trigger) ? 'A' : 'B';
  let result;
  try {
    const { analysis } = await requestBrief({ title: post.title, evidence, grade, endpoint: briefEndpoint, signal, singlePost: true });
    result = evaluateDemandBrief(analysis, evidence, { grade, endpoint: briefEndpoint, rules, role: trigger.role, sourceType, singlePost: true });
  } catch (err) {
    task?.throwIfCanceled();
    log(`需求简报失败：${err.name}；不重复请求。`);
    return { status: 'failed' };
  }
  task?.throwIfCanceled();
  if (!result.opportunity) {
    log(`未入收件箱：${({ failed: '简报无有效结果', filtered: '未通过证据、实验或硬过滤检查', no_opportunity: result.verdict?.reason })[result.status] || result.status}。`);
    return result;
  }
  let vector;
  if (db.hasActiveOpportunityBlacklist()) {
    try { vector = await embed(buildOpportunityVectorText(result.opportunity)); }
    catch (err) { log(`本地机会向量暂不可用：${err.name}。`); }
    task?.throwIfCanceled();
    if (recordBlacklistMatch('opportunity', [vector])) return recordBlocked();
  }
  const opportunityId = db.addSinglePostOpportunity(result.opportunity, evidence, vector);
  log(`单帖简报已入收件箱：${result.opportunity.demand_brief.grade} 级，机会 #${opportunityId}。`);
  return { status: 'accepted', opportunityId };
}

module.exports = { intakeSinglePost };

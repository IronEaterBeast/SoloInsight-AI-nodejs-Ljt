const { analyzePost } = require('./ai');
const { assessPaymentEvidence, getHardRejectKeywords } = require('./opportunityRules');
const { isPaymentSignal } = require('./signalClusters');

const isStrongBuyer = (row) => row.side === 'buyer' && row.severity >= 2;
const noPayment = { payment_evidence_level: 0, payment_evidence_quote: '' };

function requestDemandBrief({ title, evidence, grade, endpoint, signal, singlePost = false, onCall, onUsage }) {
  const content = evidence.map(({ post_id, type, side, role, task, severity, tried, quote }) =>
    ({ post_id, type, side, role, task, severity, tried, quote }));
  return analyzePost(title, content, 'unknown', signal, undefined, endpoint.id, { cluster: true, grade, singlePost, onCall, onUsage });
}

function evaluateDemandBrief(direction, evidence, { grade, endpoint, rules, role, score, sourceType = 'unknown', singlePost = false, onChecks }) {
  if (!direction) return { status: 'failed' };
  const { verdict, need, pain_intensity, frequency, current_workaround, why_hard, unknowns } = direction;
  if (verdict.decision === 'drop') return { status: 'no_opportunity', verdict };

  const matchingPayment = grade === 'A' && direction.payment_evidence_quote && evidence.filter(isPaymentSignal)
    .filter((row) => row.quote.includes(direction.payment_evidence_quote))
    .map((row) => assessPaymentEvidence(direction, row.quote)).find((row) => row.payment_evidence_level > 0);
  if (!matchingPayment && grade === 'A' && singlePost && evidence.some(isStrongBuyer)) grade = 'B';
  const payment = grade === 'B' ? noPayment : matchingPayment;
  const painQuote = direction.pain_evidence_quote;
  const pain_evidence_quote = painQuote && evidence.some((row) => row.side === 'buyer' && row.quote.includes(painQuote)) ? painQuote : '';
  const plan = direction.experiment_plan;
  const paymentTest = plan && /付费|付款|下单|预购|订金|定金|支付|预付|购买|订购|预订|买单|付钱|愿意花钱|\b(?:pay|paid|payment|purchase|preorder|deposit)\b/i.test(plan.pass_criteria);
  const keywords = getHardRejectKeywords(direction, rules);
  onChecks?.({ grade, painQuote: Boolean(pain_evidence_quote), paymentQuote: Boolean(matchingPayment),
    plan: Boolean(plan), paymentTest: Boolean(paymentTest), prohibited: Boolean(direction.prohibited_single_upstream), keywords });
  if (!payment || !plan || (grade === 'B' && !paymentTest) || direction.prohibited_single_upstream || keywords.length) {
    return { status: 'filtered', keywords };
  }
  return { status: 'accepted', verdict, opportunity: {
    ...direction, ...payment, pain_evidence_quote, origin_type: 'system', source_type: sourceType, score_version: singlePost ? 4 : 3,
    overall_score: singlePost ? pain_intensity * 2 : score, target_user: role, pain_point: need,
    demand_brief: { grade, need, pain_intensity, pain_evidence_quote, frequency, current_workaround, why_hard, unknowns, verdict },
    ai_endpoint_index: endpoint.index, ai_provider: endpoint.provider, ai_model: endpoint.model,
    ai_base_url_host: endpoint.baseURLHost, ai_thinking_type: endpoint.thinkingType,
  } };
}

module.exports = { isStrongBuyer, requestDemandBrief, evaluateDemandBrief };

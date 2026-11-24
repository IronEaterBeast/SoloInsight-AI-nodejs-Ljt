const SCORE_FIELDS = [
    'solo_score',
    'automation_potential',
    'asset_potential',
    'sales_dependency',
    'speed_to_money',
    'competition_risk',
];

function normalizeScoreFields(o) {
  return Object.fromEntries(SCORE_FIELDS.map((field) => {
    const value = o[field];
    return [field, Number.isFinite(value) && value >= 0 && value <= 10 ? value : null];
  }));
}

function calculateOpportunityScore(o) {
  if (![1, 2].includes(o.payment_evidence_level)) return null;
  const scores = normalizeScoreFields(o);
  const values = SCORE_FIELDS.map((field) => scores[field] ?? 5);

  const [solo, automation, asset, sales, speed, competition] = values;

  return Number((o.payment_evidence_level * 3 + 0.4 * (
    solo * 0.22 +
    automation * 0.20 +
    asset * 0.20 +
    (10 - sales) * 0.15 +
    speed * 0.13 +
    (10 - competition) * 0.10
  )).toFixed(2));
}

function normalizePaymentEvidence(o) {
  return {
    payment_evidence_level: [1, 2].includes(o.payment_evidence_level) ? o.payment_evidence_level : 0,
    payment_evidence_quote: typeof o.payment_evidence_quote === 'string' ? o.payment_evidence_quote.trim().slice(0, 250) : '',
  };
}

function assessPaymentEvidence(direction, sourceText) {
  const evidence = normalizePaymentEvidence(direction);
  const compact = (text) => text.replace(/\s+/g, ' ').trim();
  const quote = compact(evidence.payment_evidence_quote);
  const verified = evidence.payment_evidence_level > 0 && /[\p{L}\p{N}]{2,}/u.test(quote)
    && compact(sourceText).includes(quote);
  return verified ? evidence : { payment_evidence_level: 0, payment_evidence_quote: '' };
}

function hardRejectOpportunity(o, rules = []) {
  return getHardRejectKeywords(o, rules).length > 0;
}

function getHardRejectKeywords(o, rules = []) {
  const text = [
    o.title,
    o.opportunity_type,
    o.target_user,
    o.pain_point,
    o.solution,
    o.business_model,
    o.traffic_channel,
    o.risk_points,
  ].filter(Boolean).join(' ').toLowerCase();

  return rules
    .filter((rule) => rule && rule.is_active !== 0)
    .map((rule) => {
      const keyword = String(rule.keyword || rule.pattern || '').trim().toLowerCase();
      return keyword && text.includes(keyword) ? keyword : '';
    })
    .filter(Boolean);
}

module.exports = {
  calculateOpportunityScore,
  normalizeScoreFields,
  normalizePaymentEvidence,
  assessPaymentEvidence,
  hardRejectOpportunity,
  getHardRejectKeywords,
};

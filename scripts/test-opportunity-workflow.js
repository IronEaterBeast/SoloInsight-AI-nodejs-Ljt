const assert = require('node:assert/strict');
process.env.DB_PATH = ':memory:';
const db = require('../db');
const { normalizeAnalysis } = require('../ai');
const { assessPaymentEvidence, calculateOpportunityScore, getHardRejectKeywords } = require('../opportunityRules');
const { normalizeExperiment } = require('../opportunityExperiment');

db.initDb();
const plan = { hypothesis: 'Buyers will pay', action: 'Offer one paid pilot', pass_criteria: 'One paid order', stop_condition: 'No orders by deadline', days: 1, budget: 0 };
assert.equal(normalizeExperiment({ ...plan, days: 4 }), null);
assert.equal(normalizeExperiment({ ...plan, budget: 101 }), null);
const direction = normalizeAnalysis({ is_valuable: true, directions: [{
  title: 'Reconciliation', solution: 'Paid pilot', payment_evidence_level: 2, payment_evidence_quote: 'Budget: $500',
  existing_alternatives: '  Tool A ($20/month)  ', where_to_find: '  Seller Forum  ',
  experiment_plan: plan, prohibited_single_upstream: true, solo_score: 8,
}] }).directions[0];
assert.equal(direction.existing_alternatives, 'Tool A ($20/month)');
assert.equal(direction.where_to_find, 'Seller Forum');
const shortFields = ['solution', 'why_now', 'business_model', 'risk_points'];
const longText = '试'.repeat(59) + '\u{20000}' + '超出范围';
const fallbackDirection = normalizeAnalysis({ is_valuable: true, directions: [{
  title: 'Fallback', existing_alternatives: ['Unsupported type'], where_to_find: ' 原文未提及 ',
  ...Object.fromEntries(shortFields.map((field) => [field, ` ${longText} `])),
}] }).directions[0];
assert.equal(fallbackDirection.existing_alternatives, '未提及');
assert.equal(fallbackDirection.where_to_find, '未知');
for (const field of shortFields) assert.equal(fallbackDirection[field], '试'.repeat(59) + '\u{20000}');
assert.equal(direction.solo_score, 8);
assert.ok(direction.prohibited_single_upstream);
assert.deepEqual(direction.experiment_plan, plan);
assert.equal(assessPaymentEvidence(direction, 'Budget: $300').payment_evidence_level, 0);
assert.equal(assessPaymentEvidence(direction, 'Confirmed! Budget: $500.').payment_evidence_level, 2);
assert.equal(assessPaymentEvidence({ ...direction, payment_evidence_quote: '预算："小于 ５００ 元"' }, '<p>预算：「小于\n 500 元」</p>').payment_evidence_level, 2);
assert.equal(assessPaymentEvidence({ ...direction, payment_evidence_quote: "We'll pay < $500" }, '<p>We’ll pay\t＜ $５００</p>').payment_evidence_level, 2);
assert.equal(assessPaymentEvidence({ ...direction, payment_evidence_quote: 'Budget &lt; $500' }, '<p>Budget &lt; $500</p>').payment_evidence_level, 2);
assert.equal(assessPaymentEvidence({ ...direction, payment_evidence_quote: '预算 500 美元' }, '<p>Budget: $500</p>').payment_evidence_level, 0);
for (const keyword of ['号池', '反代', '逆向']) {
  assert.deepEqual(getHardRejectKeywords({ solution: `${keyword}服务`, prohibited_single_upstream: false }, [{ keyword }]), [keyword]);
}
assert.deepEqual(getHardRejectKeywords({ solution: '授权 API' }, [{ keyword: '授权', is_active: 0 }]), []);
assert.equal(calculateOpportunityScore({ payment_evidence_level: 2 }), 8);
assert.equal(calculateOpportunityScore({ payment_evidence_level: 1 }), 5);
assert.equal(calculateOpportunityScore({ payment_evidence_level: 0 }), null);

assert.deepEqual(db.getExperimentStats(), []);
const source = db.addSource('Demand fixture', 'http://localhost:3100/demand.html', 3, 'demand');
const post = db.addPost(source.id, 'http://localhost:3100/demand.html?case=budget', 'Demand', 1, 'completed', false);
const analysisId = db.addPostAiAnalysis({ post_id: post.id, endpoint_id: 'fixture', ai_model: 'fixture', status: 'success' });
db.addPostAiOpportunityResult({ analysis_id: analysisId, post_id: post.id, endpoint_id: 'fixture', result_status: 'hard_rejected', direction, matched_keywords: ['prohibited_single_upstream'] });
const legacy = db.addOpportunity({ title: 'Legacy', overall_score: 9 });
db.updateOpportunityLabel(legacy, 'rejected', 'No buyer', 'payment');
assert.equal(db.getOpportunityById(legacy).rejection_tag, 'payment');
assert.equal(db.getOpportunityById(legacy).rejection_reason, 'No buyer');
assert.equal(db.getOpportunityById(legacy).overall_score, 9);
assert.equal(db.getOpportunityById(legacy).score_version, null);
assert.equal(db.getOpportunityDetail(legacy).existing_alternatives, '');
assert.equal(db.getOpportunityDetail(legacy).where_to_find, '');
const badPlan = db.addOpportunity({ title: 'Invalid plan', experiment_plan: ['not a plan'], source_type: 'demand', ai_model: 'fixture' });
assert.equal(db.getOpportunityById(badPlan).experiment_plan, null);

const ids = Array.from({ length: 5 }, (_, i) => db.addOpportunity({
  title: `Fixture ${i}`, score_version: 2, overall_score: 8, source_type: 'demand', ai_model: 'fixture', experiment_plan: plan,
  existing_alternatives: direction.existing_alternatives, where_to_find: direction.where_to_find,
}));
const [first, second, third] = ids;
for (const id of ids) db.addPostOpportunity(post.id, id);
db.addPostAiOpportunityResult({ analysis_id: analysisId, post_id: post.id, endpoint_id: 'fixture', opportunity_id: first, result_status: 'accepted', direction: { ...direction, source_type: 'demand' } });
const brief = db.getOpportunityDetail(first);
assert.equal(brief.existing_alternatives, direction.existing_alternatives);
assert.equal(brief.where_to_find, direction.where_to_find);
assert.equal(brief.post_count, 1);
assert.equal(brief.source_count, 1);
assert.equal(brief.discovered_by_apis[0].endpoint_id, 'fixture');
assert.equal(db.getOpportunities().items[0].score_version, 2);
const now = Date.now();
assert.equal(db.startExperiment(first, null, 2, now), null);
assert.equal(db.startExperiment(second, null, 2, now), null);
assert.equal(db.startExperiment(third, null, 2, now), 'experiment_limit');
assert.equal(db.concludeExperiment(first, 'passed', 'One paid order', now + 1), null);
assert.equal(db.startExperiment(first, null, 2, now + 2), 'experiment_exists');
assert.equal(db.expireExperiments(now + 86400000), 1);
assert.equal(db.expireExperiments(now + 86400000), 0);
assert.equal(db.getOpportunityValidationLogs(second)[0].outcome, 'expired');
assert.equal(db.getOpportunities().items.find((item) => item.id === second).experiment_status, 'expired');
assert.equal(db.getOpportunityValidationLogs(first)[0].outcome, 'passed');
assert.equal(db.concludeExperiment(second, 'passed', 'Too late', now + 86400000), 'experiment_not_active');
const stats = db.getExperimentStats();
assert.deepEqual(stats.find((row) => row.key === 'unknown').conversion, { count: 0, total: 1, rate: null });
for (const row of stats.filter((row) => row.key !== 'unknown')) {
  const total = row.dimension === 'source' ? 5 : 6;
  assert.deepEqual(row.conversion, { count: 2, total, rate: 2 / total });
  assert.deepEqual(row.pass, { count: 1, total: 1, rate: null });
  assert.deepEqual(row.stop, { count: 0, total: 1, rate: null });
  assert.equal(row.expired, 1);
}
assert.equal(stats.length, 4);

console.log('Opportunity workflow assertions passed.');

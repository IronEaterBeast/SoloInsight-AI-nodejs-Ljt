const assert = require('node:assert/strict');
process.env.DB_PATH = ':memory:';
const db = require('../db');
const { normalizeAnalysis, rejectedExampleMessages } = require('../ai');
const { assessPaymentEvidence, calculateOpportunityScore } = require('../opportunityRules');
const { normalizeExperiment } = require('../opportunityExperiment');

db.initDb();
const plan = { hypothesis: 'Buyers will pay', action: 'Offer one paid pilot', pass_criteria: 'One paid order', stop_condition: 'No orders by deadline', days: 1, budget: 0 };
assert.equal(normalizeExperiment({ ...plan, days: 4 }), null);
assert.equal(normalizeExperiment({ ...plan, budget: 101 }), null);
const direction = normalizeAnalysis({ is_valuable: true, directions: [{
  title: 'Reconciliation', solution: 'Paid pilot', payment_evidence_level: 2, payment_evidence_quote: 'Budget: $500',
  experiment_plan: plan, prohibited_single_upstream: true, solo_score: 8,
}] }).directions[0];
assert.equal(direction.solo_score, 8);
assert.ok(direction.prohibited_single_upstream);
assert.deepEqual(direction.experiment_plan, plan);
assert.equal(assessPaymentEvidence(direction, 'Budget: $300').payment_evidence_level, 0);
assert.equal(assessPaymentEvidence(direction, 'Confirmed! Budget: $500.').payment_evidence_level, 2);
assert.equal(calculateOpportunityScore({ payment_evidence_level: 2 }), 8);
assert.equal(calculateOpportunityScore({ payment_evidence_level: 1 }), 5);
assert.equal(calculateOpportunityScore({ payment_evidence_level: 0 }), null);

assert.equal(db.getRejectedSummary(), '');
assert.deepEqual(rejectedExampleMessages(''), []);
assert.deepEqual(db.getExperimentStats(), []);
const source = db.addSource('Demand fixture', 'http://localhost:3100/demand.html', 3, 'demand');
const post = db.addPost(source.id, 'http://localhost:3100/demand.html?case=budget', 'Demand', 1, 'completed', false);
const analysisId = db.addPostAiAnalysis({ post_id: post.id, endpoint_id: 'fixture', ai_model: 'fixture', status: 'success' });
db.addPostAiOpportunityResult({ analysis_id: analysisId, post_id: post.id, endpoint_id: 'fixture', result_status: 'hard_rejected', direction, matched_keywords: ['prohibited_single_upstream'] });
const legacy = db.addOpportunity({ title: 'Legacy', overall_score: 9 });
db.updateOpportunityLabel(legacy, 'rejected', 'No buyer', 'payment');
assert.match(db.getRejectedSummary(), /payment.*Legacy.*No buyer/);
assert.match(rejectedExampleMessages(db.getRejectedSummary())[0].content, /prohibited_single_upstream/);
assert.equal(db.getOpportunityById(legacy).overall_score, 9);
assert.equal(db.getOpportunityById(legacy).score_version, null);

const ids = Array.from({ length: 5 }, (_, i) => db.addOpportunity({
  title: `Fixture ${i}`, score_version: 2, overall_score: 8, source_type: 'demand', ai_model: 'fixture', experiment_plan: plan,
}));
const [first, second, third] = ids;
for (const id of ids) db.addPostOpportunity(post.id, id);
db.addPostAiOpportunityResult({ analysis_id: analysisId, post_id: post.id, endpoint_id: 'fixture', opportunity_id: first, result_status: 'accepted', direction: { ...direction, source_type: 'demand' } });
assert.equal(db.getOpportunities().items[0].score_version, 2);
const now = Date.now();
assert.equal(db.startExperiment(first, null, 2, now), null);
assert.equal(db.startExperiment(second, null, 2, now), null);
assert.equal(db.startExperiment(third, null, 2, now), 'experiment_limit');
assert.equal(db.concludeExperiment(first, 'passed', 'One paid order', now + 1), null);
assert.equal(db.startExperiment(first, null, 2, now + 2), 'experiment_exists');
assert.equal(db.expireExperiments(now + 86400000), 1);
assert.equal(db.expireExperiments(now + 86400000), 0);
assert.equal(db.getOpportunityValidationLogs(second)[0].outcome, 'stopped');
assert.equal(db.getOpportunityValidationLogs(first)[0].outcome, 'passed');
assert.equal(db.concludeExperiment(second, 'passed', 'Too late', now + 86400000), 'experiment_not_active');
const stats = db.getExperimentStats();
assert.deepEqual(stats.find((row) => row.key === 'unknown').conversion, { count: 0, total: 1, rate: null });
for (const row of stats.filter((row) => row.key !== 'unknown')) {
  assert.deepEqual(row.conversion, { count: 2, total: 5, rate: 0.4 });
  assert.deepEqual(row.pass, { count: 1, total: 2, rate: null });
  assert.deepEqual(row.stop, { count: 1, total: 2, rate: null });
}
assert.equal(stats.length, 4);
console.log('Opportunity workflow assertions passed.');

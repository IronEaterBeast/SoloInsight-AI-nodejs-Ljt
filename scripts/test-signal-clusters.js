const assert = require('node:assert/strict');
const { once } = require('node:events');
process.env.DB_PATH = ':memory:';
process.env.SIGNAL_CLUSTER_TOP_N = '3';
process.env.LEGACY_POST_OPPORTUNITIES = 'false';
const ai = require('../ai');
const vectorizer = require('../vectorizer');
const { validateSignals } = require('../signalExtractor');
const { weekKey } = require('../signalClusters');
const db = require('../db');
assert.equal(require('../config').LEGACY_POST_OPPORTUNITIES, false);

assert.equal(weekKey(Date.parse('2026-11-22T16:00:00Z')), Date.parse('2026-11-22T16:00:00Z'));
const signal = { type: 'spend', role: 'merchant', task: 'reconcile', quote: 'We paid $500' };
assert.equal(validateSignals({ signals: [signal, { ...signal, quote: 'invented' }] }, '<p>We paid $500</p>').discarded, 1);
vectorizer.encode = async (text) => text.includes('unrelated') ? [0, 0, 0, 1] : text.includes('packing') ? [0, 0, 1, 0] : text.includes('shipping') ? [0, 1, 0, 0] : [1, 0, 0, 0];
require('../signalExtractor').signalEndpoint = () => ({ id: 'fixture', model: 'mock', index: 0 });
let calls = 0;
ai.analyzePost = async (title, content, rejected, sourceType, abort, callback, endpoint, flags) => {
  calls++;
  try {
    assert.match(title, /reconcile|shipping/);
    assert.match(content, /We paid \$500/);
    assert.equal(endpoint, 'fixture');
    assert.equal(flags.cluster, true);
  } catch (err) { console.error(err); throw err; }
  return { analysis: { directions: [{ title: 'Reconciliation', payment_evidence_level: 2, payment_evidence_quote: title.includes('shipping') ? 'Tool is awkward' : 'We paid $500',
    experiment_plan: { hypothesis: 'Buyer pays', action: 'Offer one pilot', pass_criteria: 'One order', stop_condition: 'No orders', days: 1, budget: 0 } }] } };
};

async function main() {
  const app = require('../server');
  const sources = [db.addSource('A', 'https://fixture.test/a'), db.addSource('B', 'https://fixture.test/b')];
  for (const [index, task] of ['reconcile', 'reconcile', 'reconcile', 'unrelated', 'packing', 'packing', 'packing', 'shipping', 'shipping', 'shipping'].entries()) {
    const post = db.addPost(sources[index % 2].id, `https://fixture.test/posts/${index}`, task, 0, 'signals_extracted', false);
    const signals = [{ ...signal, task, type: task === 'packing' ? 'pain' : 'spend', alternative: 'unknown' }];
    if (!index || index === 7) signals.push({ ...signals[0], type: 'tool_dissatisfaction', quote: 'Tool is awkward' });
    assert.ok(db.savePostSignals(post.id, { model: 'mock', discarded: 0, signals }));
    assert.equal(db.savePostSignals(post.id, { model: 'mock', discarded: 0, signals }), false);
  }
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api`;
    async function json(path, body) {
      const res = await fetch(base + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      return res.json();
    }
    assert.equal(await json('/signal-extractions/latest'), null);
    const older = db.startSignalExtractionRun();
    db.finishSignalExtractionRun(older, 7);
    const latest = db.startSignalExtractionRun();
    for (const index of [10, 11]) {
      const post = db.addPost(sources[index % 2].id, `https://fixture.test/posts/${index}`, 'summary', 0, 'signals_extracted', false);
      const signals = index === 10 ? [{ ...signal, alternative: 'unknown' }] : [];
      assert.ok(db.savePostSignals(post.id, { model: 'mock', discarded: index - 8, signals }, latest));
      assert.equal(db.savePostSignals(post.id, { model: 'mock', discarded: 99, signals }, latest), false);
    }
    assert.equal((await json('/signal-extractions/latest')).failed, 7);
    db.finishSignalExtractionRun(latest, 1);
    db.startSignalExtractionRun();
    const { finished_at, ...summary } = await json('/signal-extractions/latest');
    assert.ok(finished_at > 0);
    assert.deepEqual(summary, { failed: 1, processed: 2, discarded: 5, retained: 1 });
    const { week, items } = await json('/signal-clusters/rebuild', {});
    const [top] = items;
    const second = items.find((row) => row.task === 'packing');
    const other = items.find((row) => row.task === 'unrelated');
    assert.equal(top.post_count, 4);
    assert.equal(top.evidence_count, 5);
    assert.equal(top.spend, 4);
    assert.equal(top.dissatisfaction, 1);
    assert.equal(top.sources.length, 2);
    assert.equal(top.eligible, true);
    assert.equal(second.eligible, true);
    assert.equal(other.eligible, false);
    assert.equal(calls, 0);
    const { items: synthesized } = await json('/signal-clusters/synthesize', {});
    const [accepted] = synthesized;
    assert.equal(accepted.result, 'accepted');
    await json('/signal-clusters/synthesize', {});
    assert.equal(calls, 2);
    assert.equal(synthesized.find((row) => row.task === 'packing').result, null);
    assert.equal(synthesized.find((row) => row.task === 'shipping').result, 'filtered');
    assert.equal((await json(`/opportunities/${accepted.opportunity_id}/signals`)).length, 5);
    const reviewed = await json(`/signal-clusters/${week}/${top.anchor}/review`, { review: 'confirmed' });
    assert.deepEqual(reviewed.sources.map(({ reviewed, confirmed }) => [reviewed, confirmed]), [[1, 1], [1, 1]]);
    assert.equal((await json('/signal-clusters/rebuild', {})).items[0].review, 'confirmed');
    const original = db.getSignalClusters(week)[0];
    const shifted = { ...original, anchor: original.signal_ids[1], signal_ids: original.signal_ids.slice(1), review: undefined, inherited_review: undefined };
    db.saveSignalClusters(week, [shifted]);
    assert.deepEqual(db.getSignalClusters(week).filter((row) => row.task === 'reconcile').map((row) => [row.anchor, row.review]), [[shifted.anchor, 'confirmed']]);
    const nextWeek = week + 7 * 86400000;
    db.saveSignalClusters(nextWeek, [shifted]);
    assert.equal(db.getSignalClusters(nextWeek)[0].review, 'confirmed');
    assert.deepEqual(db.getSignalSourceReviews().map(({ reviewed }) => reviewed), [1, 1]);
  } finally { server.close(); }
  console.log('Signal extraction, clustering and synthesis assertions passed.');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

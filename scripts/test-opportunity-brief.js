const assert = require('node:assert/strict');
process.env.DB_PATH = ':memory:';
const app = require('../server');
const db = require('../db');

async function main() {
  const current = db.addOpportunity({ title: 'Current', score_version: 2, payment_evidence_level: 1 });
  const history = db.addOpportunity({ title: 'History', overall_score: 50 });
  const noPayment = db.addOpportunity({ title: 'No payment', score_version: 2, payment_evidence_level: 0 });
  const demand = db.addSource('Buyers', 'https://buyers.invalid/', 3, 'demand');
  const product = db.addSource('Listings', 'https://products.invalid/', 3, 'product');
  const offer = db.addPost(product.id, 'https://products.invalid/offer', 'Product listing', 1, 'legacy', false);
  const request = db.addPost(demand.id, 'https://buyers.invalid/request', 'Buyer request', 1, 'completed', false);
  const extra = db.addPost(demand.id, 'https://buyers.invalid/extra', 'Another post', 1, 'legacy', false);
  const unassigned = db.addPost(null, 'https://archive.invalid/post', 'Archived post', 1, 'legacy', false);
  db.addPostOpportunity(offer.id, current);
  db.addPostOpportunity(extra.id, current);
  db.addPostOpportunity(unassigned.id, history);

  const longQuote = '需'.repeat(179) + '\u{20000}' + 'too long';
  const signals = [['change', 'Low priority'], ['pain', longQuote], ['paid_request', 'My budget is $500']]
    .map(([type, quote]) => ({ type, quote, role: 'buyer', task: 'reconcile', alternative: 'unknown' }));
  db.savePostSignals(request.id, { model: 'fixture', discarded: 0, signals });
  const analysis = db.addPostAiAnalysis({ post_id: request.id, endpoint_id: 'fixture', status: 'success' });
  // This legacy association has no corresponding post_opportunities row.
  db.addPostAiOpportunityResult({ analysis_id: analysis, post_id: request.id, endpoint_id: 'fixture',
    opportunity_id: current, result_status: 'accepted', direction: { payment_evidence_level: 1, payment_evidence_quote: 'My budget is $500' } });
  const duplicate = db.addPostAiAnalysis({ post_id: extra.id, endpoint_id: 'fixture', status: 'success' });
  db.addPostAiOpportunityResult({ analysis_id: duplicate, post_id: extra.id, endpoint_id: 'fixture',
    opportunity_id: current, result_status: 'accepted' });

  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const base = `http://127.0.0.1:${server.address().port}`;
    async function get(path) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      return response.json();
    }
    const page = await get(`/api/opportunities/${current}/posts?pageSize=1`);
    const detail = await get(`/api/opportunities/${current}`);
    assert.deepEqual([detail.post_count, detail.source_count, page.total, page.source_count], [3, 2, 3, 2]);
    assert.equal(page.items.length, 1);
    assert.deepEqual(detail.product_posts.map((post) => post.id), [offer.id]);
    const { items } = await get(`/api/opportunities/${current}/posts`);
    assert.equal(items.find((post) => post.id === offer.id).evidence_role, 'product');
    const buyerPost = items.find((post) => post.id === request.id);
    assert.equal(buyerPost.evidence_role, 'demand');
    assert.deepEqual(buyerPost.evidence_quotes, ['My budget is $500', '需'.repeat(179) + '…']);
    assert.deepEqual(items.find((post) => post.id === extra.id).evidence_quotes, []);
    const archive = await get(`/api/opportunities/${history}/posts`);
    assert.deepEqual([archive.total, archive.source_count, archive.items[0].evidence_quotes, archive.items[0].evidence_role], [1, 0, [], null]);
    assert.deepEqual((await get('/api/opportunities?scoreScope=current')).items.map((row) => row.id), [current]);
    const historyPage = await get('/api/opportunities?scoreScope=history&pageSize=1');
    assert.equal(historyPage.total, 2);
    assert.deepEqual(new Set((await get('/api/opportunities?scoreScope=history')).items.map((row) => row.id)), new Set([history, noPayment]));
    assert.equal((await get('/api/opportunities')).total, 3);

    const addCluster = (grade, score) => db.addOpportunity({ title: grade + score, score_version: 3, overall_score: score, demand_brief: { grade } });
    const bHigh = addCluster('B', 40);
    const aLow = addCluster('A', 10);
    const aHigh = addCluster('A', 20);
    const bLow = addCluster('B', 30);
    const first = await get('/api/opportunities?scoreScope=current&pageSize=2&page=1');
    const second = await get('/api/opportunities?scoreScope=current&pageSize=2&page=2');
    assert.deepEqual(first.items.map((row) => row.id), [aHigh, aLow]);
    assert.deepEqual(second.items.map((row) => row.id), [bHigh, bLow]);

    const manual = db.addOpportunity({ title: 'Manual opportunity', origin_type: 'manual', label: 'pending' });
    const manualPath = '/api/opportunities?originType=manual';
    assert.deepEqual((await get(`${manualPath}&label=pending`)).items.map((row) => row.id), [manual]);
    assert.deepEqual((await get(`${manualPath}&scoreScope=current`)).items.map((row) => row.id), [manual]);
    assert.equal((await get(`${manualPath}&scoreScope=history`)).total, 0);

    for (const label of ['focus', 'consider', 'later', 'rejected']) {
      const response = await fetch(`${base}/api/opportunities/${manual}/label`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }),
      });
      assert.equal(response.status, 200);
      const matching = await get(`${manualPath}&scoreScope=current&label=${label}&pageSize=1`);
      assert.equal(matching.total, 1);
      assert.deepEqual(matching.items.map((row) => row.id), [manual]);
      assert.equal((await get(`${manualPath}&label=pending`)).total, 0);
    }
  } finally {
    server.close();
  }
  console.log('Opportunity brief HTTP assertions passed.');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

const assert = require('node:assert/strict');
const { once } = require('node:events');
process.env.DB_PATH = ':memory:';
const app = require('../server');
const db = require('../db');
const { intakeSinglePost } = require('../singlePostIntake');
const { validateSignals } = require('../signalExtractor');
const { normalizeClusterAnalysis } = require('../ai');
const { DAY, weekKey } = require('../signalClusters');
const { getSimilarDemandReferences } = require('../signalReferences');

const pain = { type: 'pain', side: 'buyer', role: '网店店主', task: '核对平台账单', severity: 2,
  quote: '每周都得花两小时核对平台账单。', alternative: 'unknown' };
const paid = { ...pain, type: 'spend', severity: 0, quote: '我已经付了 50 元请人帮忙。' };
const weak = { ...pain, severity: 1 };
const seller = { ...paid, side: 'seller', quote: '我提供核对账单服务，每月 50 元。' };
const digest = { worth_reading: true, category: '价格与成本变化', summary: '平台加收手续费。', quote: '平台从今天起加收 2% 手续费。' };
const { worth_reading, ...digestFields } = digest;
const endpoint = { id: 'mock', model: 'mock' };

async function main() {
  const sourceA = db.addSource('甲来源', 'https://fixture.test/a');
  const sourceB = db.addSource('乙来源', 'https://fixture.test/b');
  const sourceC = db.addSource('丙来源', 'https://fixture.test/c');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (url) => {
    const response = await fetch(`${base}/api${url}`);
    assert.equal(response.status, 200);
    return response.json();
  };

  const digestList = (status = 'unread') => get(`/post-digests?status=${status}`);
  const setDigestStatus = (postId, status) => fetch(`${base}/api/post-digests/${postId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }),
  });
  let extractions = 0, briefs = 0;
  const logs = [];
  const add = (source, name) => db.addPost(source.id, `https://fixture.test/${name}`, name, 0, 'pending', false);
  const input = (post, signals, extra = {}) => ({ post, content: '全文不会送进简报', endpoint, briefEndpoint: endpoint,
    rules: [], log: (message) => logs.push(message), embed: async () => [1, 0],
    extract: async () => { extractions++; return { model: 'mock', discarded: 0, signals }; },
    requestBrief: async ({ singlePost, evidence, grade }) => {
      briefs++;
      assert.ok(singlePost);
      assert.deepEqual([...new Set(evidence.map((row) => row.post_id))], [post.id]);
      return { analysis: normalizeClusterAnalysis({ need: pain.task, pain_intensity: 4, pain_evidence_quote: pain.quote,
        payment_evidence_level: grade === 'A' ? 2 : 0, payment_evidence_quote: grade === 'A' ? paid.quote : '',
        verdict: { decision: 'validate', reason: '需要复核' }, experiment_plan: { hypothesis: '有人付费', action: '邀请店主',
          pass_criteria: '一笔付费订单', stop_condition: '没有订单', days: 1, budget: 0 } }) };
    }, ...extra });

  const inputWithDigest = (post, signals, rawDigest) => input(post, signals, {
    extract: async () => {
      extractions++;
      const content = [...signals.map((item) => item.quote), '平台从今天起加收 ２％ 手续费。'].join(' ');
      return { ...validateSignals({ signals, digest: rawDigest }, content, { strict: true }), model: endpoint.model };
    },
  });

  try {
    const strongPost = add(sourceA, '强信号原帖');
    const strongInput = inputWithDigest(strongPost, [pain, seller], digest);
    const [accepted, duplicate] = await Promise.all([intakeSinglePost(strongInput), intakeSinglePost(strongInput)]);
    assert.equal(accepted.status, 'accepted');
    assert.equal(duplicate.status, 'already_attempted');
    const id = accepted.opportunityId;
    const detail = () => get(`/opportunities/${id}`);
    const inbox = () => get('/opportunities?scoreScope=current');
    const before = await detail();
    assert.equal(before.demand_brief.grade, 'B');
    assert.equal(before.similar_demand.post_count, 0);
    assert.deepEqual(before.product_posts, []);
    assert.equal((await get(`/opportunities/${id}/posts`)).items[0].evidence_role, 'demand');
    assert.deepEqual((await inbox()).items.map((row) => [row.id, row.similar_post_count]), [[id, 0]]);
    assert.equal(db.getPostByUrl(strongPost.url).is_valuable, 1);

    const weakPost = add(sourceA, '弱信号原帖');
    assert.equal((await intakeSinglePost(input(weakPost, [weak, { ...weak, quote: '一般抱怨，也提到了账单。' }]))).status, 'weak');
    assert.equal((await intakeSinglePost(input(add(sourceC, '卖方原帖'), [seller]))).status, 'weak');
    assert.equal(briefs, 1);
    assert.equal((await detail()).similar_demand.post_count, 1);
    assert.ok(logs.some((line) => line.includes('强度均低于 2')));
    assert.ok(logs.some((line) => line.includes('无买方信号')));

    const paidPost = add(sourceB, '付费原帖');
    const paymentResult = await intakeSinglePost(inputWithDigest(paidPost, [paid, pain], { ...digest, quote: '虚构引文' }));
    assert.equal(paymentResult.status, 'accepted');
    assert.equal((await get(`/opportunities/${paymentResult.opportunityId}`)).demand_brief.grade, 'A');
    assert.deepEqual((await inbox()).items.map((row) => row.id), [paymentResult.opportunityId, id]);
    const ref = (await detail()).similar_demand;
    assert.deepEqual([ref.post_count, ref.source_count, ref.payment_post_count], [2, 2, 1]);
    assert.deepEqual(new Set(ref.posts.map((row) => row.url)), new Set([weakPost.url, paidPost.url]));
    assert.equal(ref.earliest_at, weakPost.crawled_at);
    assert.equal(ref.latest_at, paidPost.crawled_at);
    assert.equal((await inbox()).items.find((row) => row.id === id).similar_post_count, 2);
    assert.equal((await get('/signal-clusters')).items[0].post_count, 3);
    assert.deepEqual(db.getSignalClusters(weekKey()), []);
    assert.equal(briefs, 2);
    assert.equal(extractions, 4);
    const originalNow = Date.now;
    try {
      Date.now = () => originalNow() + 45 * DAY;
      assert.equal(getSimilarDemandReferences([id]).get(id).post_count, 2);
    } finally { Date.now = originalNow; }

    const failed = add(sourceA, '失败原帖');
    let failedAttempts = 0;
    const failedInput = input(failed, [], { extract: async () => { failedAttempts++; throw Error('offline'); } });
    assert.equal((await intakeSinglePost(failedInput)).status, 'extraction_failed');
    assert.equal((await intakeSinglePost(failedInput)).status, 'already_attempted');
    assert.equal(failedAttempts, 1);

    assert.deepEqual((await digestList()).items, []);
    const digestPost = add(sourceA, '动态原帖');
    const digestInput = inputWithDigest(digestPost, [], digest);
    assert.equal((await intakeSinglePost(digestInput)).status, 'weak');
    assert.equal((await intakeSinglePost(digestInput)).status, 'already_attempted');
    assert.equal(extractions, 5);
    assert.equal(briefs, 2);
    const [row] = (await digestList()).items;
    assert.deepEqual([row.post_id, row.title, row.url, row.source_name, row.category, row.summary, row.quote],
      [digestPost.id, digestPost.title, digestPost.url, '甲来源', digest.category, digest.summary, digest.quote]);
    assert.equal((await setDigestStatus(digestPost.id, 'invalid')).status, 400);
    assert.equal((await setDigestStatus(strongPost.id, 'read')).status, 404);
    for (const status of ['read', 'favorite', 'unread']) {
      assert.equal((await setDigestStatus(digestPost.id, status)).status, 200);
      assert.deepEqual((await digestList(status)).items.map((item) => item.post_id), [digestPost.id]);
    }

    const optOutPost = add(sourceA, '不值得读原帖');
    assert.equal((await intakeSinglePost(inputWithDigest(optOutPost, [], { ...digest, worth_reading: false }))).status, 'weak');
    assert.equal(db.addPostDigest(digestPost.id, digestFields), false);
    assert.equal(db.addPostDigest(strongPost.id, digestFields), false);
    assert.deepEqual((await digestList()).items.map((item) => item.post_id), [digestPost.id]);

    if (process.argv.includes('--browser')) {
      const { chromium } = require('playwright');
      const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
      try {
        for (const width of [1280, 420]) {
          const page = await browser.newPage({ viewport: { width, height: 900 } });
          await page.goto(base);
          await page.locator('#opportunityInboxTab').click();
          const row = page.locator(`[data-opportunity-id="${id}"]`);
          await row.getByText('相似 2', { exact: true }).waitFor();
          await row.locator('.inbox-title').click();
          const summary = page.locator('.demand-references summary');
          assert.match(await summary.textContent(), /此前 2 篇帖子 \/ 2 个来源.*其中 1 篇含付费表述/);
          await summary.click();
          assert.equal(await page.locator('.demand-references').getByRole('link', { name: paidPost.title }).getAttribute('href'), paidPost.url);
          await page.locator('#postDigestsTab').click();
          const card = page.locator(`.digest-card[data-post-id="${digestPost.id}"]`);
          assert.equal(await card.getByRole('link', { name: digestPost.title }).getAttribute('href'), digestPost.url);
          assert.equal(await card.locator('blockquote').textContent(), digest.quote);
          await card.getByRole('button', { name: '标为已读' }).click();
          await page.getByText('暂无未读动态').waitFor();
          await page.locator('#digestSegments').getByRole('button', { name: '已读' }).click();
          await card.getByRole('button', { name: '收藏' }).click();
          await page.getByText('暂无已读动态').waitFor();
          await page.locator('#digestSegments').getByRole('button', { name: '收藏' }).click();
          await card.getByRole('button', { name: '标为未读' }).click();
          await page.getByText('暂无收藏动态').waitFor();
          await page.locator('[data-tab="signal-clusters"]').click();
          await page.getByRole('button', { name: '手动综合高分聚类' }).waitFor();
          assert.equal(await page.getByRole('button', { name: '更新聚类' }).count(), 0);
          await page.close();
        }
      } finally { await browser.close(); }
    }
    const invalidPost = add(sourceA, '无有效摘要原帖');
    assert.equal((await intakeSinglePost(inputWithDigest(invalidPost, [weak], { ...digest, quote: '虚构引文' }))).status, 'weak');
    assert.equal(db.getSignalCorpus(0, { postId: invalidPost.id }).length, 1);
    assert.deepEqual((await digestList()).items.map((item) => item.post_id), [digestPost.id]);
    db.addPostOpportunity(digestPost.id, id);
    assert.deepEqual((await digestList()).items, []);
    assert.equal((await setDigestStatus(digestPost.id, 'read')).status, 404);
  } finally { server.close(); }
  console.log('Single-post intake, request limits, dynamic feed and live reference assertions passed.');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

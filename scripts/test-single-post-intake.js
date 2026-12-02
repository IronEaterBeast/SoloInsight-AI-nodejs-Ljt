const assert = require('node:assert/strict');
const { once } = require('node:events');
process.env.DB_PATH = ':memory:';
delete process.env.OPPORTUNITY_BLACKLIST_SIMILARITY;
require('../vectorizer').encode = async () => { throw new Error('fixture model unavailable'); };
const app = require('../server');
const db = require('../db');
const { intakeSinglePost } = require('../singlePostIntake');
const { createBlacklistEntry } = require('../opportunityBlacklist');
const { validateSignals } = require('../signalExtractor');
const { normalizeClusterAnalysis } = require('../ai');
const { DAY, weekKey } = require('../signalClusters');
const { getSimilarDemandReferences } = require('../signalReferences');
const { summarizeCrawl } = require('../crawlCompletion');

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
          const row = page.locator('.inbox-row').filter({ has: page.locator(`[href="/opportunities/${id}"]`) });
          await row.getByText('相似 2 篇', { exact: true }).waitFor();
          await row.locator('.inbox-title').click();
          const summary = page.locator('.demand-references summary');
          assert.match(await summary.textContent(), /此前 2 篇帖子 \/ 2 个来源.*其中 1 篇含付费表述/);
          await summary.click();
          assert.equal(await page.locator('.demand-references').getByRole('link', { name: paidPost.title }).getAttribute('href'), paidPost.url);
          await page.locator('#postDigestsTab').click();
          const card = page.locator(`#digestList [data-post-id="${digestPost.id}"]`);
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

    db.addOpportunityVector(id, [0, 1]);
    const labelRequest = (blacklist) => fetch(`${base}/api/opportunities/${id}/label`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'rejected', reason: '不做此类账单工具', reasonTag: 'reach', blacklist }),
    });
    const blacklistRows = () => get('/opportunity-blacklist');
    assert.equal((await labelRequest(false)).status, 200);
    assert.deepEqual(await blacklistRows(), []);
    assert.equal((await labelRequest(true)).status, 200);
    assert.equal((await detail()).label, 'rejected');
    assert.equal((await detail()).rejection_reason, '不做此类账单工具');
    assert.equal((await detail()).rejection_tag, 'reach');
    const previousIds = (await inbox()).items.map((item) => item.id);
    const briefsBefore = briefs;
    const extractionsBefore = extractions;
    const runCandidate = async (name, signalVector, opportunityVector, hasDigest = false) => {
      const post = add(sourceC, name);
      const candidateInput = hasDigest ? inputWithDigest(post, [pain], digest) : input(post, [pain]);
      const result = await intakeSinglePost({ ...candidateInput,
        embed: async (text) => text === pain.task ? null : text === [pain.role, pain.task].join('\n') ? signalVector : opportunityVector });
      return { result, post };
    };
    // Cosine with the indexed buyer anchor [1, 0] is exactly 4/5.
    const atThreshold = await runCandidate('正好达到阈值', [4, 3], [0, 1], true);
    assert.deepEqual(atThreshold.result, { status: 'blacklisted', reason: '黑名单' });
    assert.equal(briefs, briefsBefore);
    assert.equal(extractions, extractionsBefore + 1);
    assert.equal(db.getPostByUrl(atThreshold.post.url).analysis_status, 'blacklisted');
    assert.deepEqual((await digestList()).items.map((item) => item.post_id), [atThreshold.post.id]);
    assert.equal((await blacklistRows())[0].hit_count, 1);

    // Swap the anchors across input kinds. A cross-kind comparison would block this post.
    const crossKind = await runCandidate('两类向量分开比较', [0, 1], [1, 0]);
    assert.equal(crossKind.result.status, 'accepted');
    assert.equal((await blacklistRows())[0].hit_count, 1);
    const belowThreshold = await runCandidate('低于阈值', [4, 3.01], [1, 0]);
    assert.equal(belowThreshold.result.status, 'accepted');
    const afterBrief = await runCandidate('简报后命中', [0, 1], [3, 4], true);
    assert.equal(afterBrief.result.status, 'blacklisted');
    assert.equal(briefs, briefsBefore + 3);
    assert.deepEqual((await digestList()).items.map((item) => item.post_id).sort(), [atThreshold.post.id, afterBrief.post.id].sort());
    const newIds = (await inbox()).items.map((item) => item.id).filter((id) => !previousIds.includes(id));
    assert.deepEqual(new Set(newIds), new Set([crossKind.result.opportunityId, belowThreshold.result.opportunityId]));
    const [entry] = await blacklistRows();
    assert.equal(entry.hit_count, 2);
    assert.ok(entry.last_hit_at >= entry.blocked_at);
    assert.equal(entry.enabled, 1);
    assert.equal(entry.signal_vectors, undefined);
    assert.equal(entry.legacy_matching, 1);
    const hits = await get(`/opportunity-blacklist/${id}/hits`);
    assert.deepEqual(await get('/opportunity-blacklist/hits'), hits);
    assert.equal(hits.length, 2);
    for (const [hit, { post }, stage] of [[hits[0], afterBrief, 'after_brief'], [hits[1], atThreshold, 'before_brief']]) {
      assert.equal(hit.post_id, post.id);
      assert.equal(hit.post_title, post.title);
      assert.equal(hit.post_url, post.url);
      assert.equal(hit.opportunity_id, id);
      assert.equal(hit.blacklist_title, entry.title);
      assert.equal(hit.stage, stage);
      assert.equal(hit.similarity, 0.8);
      assert.ok(hit.hit_at >= entry.blocked_at && hit.hit_at <= entry.last_hit_at);
    }
    const summary = summarizeCrawl('cycle', { sources: [
      { mode: 'combined', discover: { observedAdded: 2 }, analyze: { processed: 2, blacklistBlocked: 1 } },
      { mode: 'analyze', processed: 2, blacklistBlocked: 1 },
    ] }, Date.now());
    assert.equal(summary.blacklistBlocked, entry.hit_count);
    assert.equal(summary.analyzed, 4);
    assert.equal(summary.failed, 0);

    if (process.argv.includes('--browser')) {
      const { chromium } = require('playwright');
      const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
      try {
        const page = await browser.newPage();
        await page.goto(base);
        await page.locator('#opportunityInboxTab').click();
        const row = page.locator('.inbox-row').filter({ has: page.locator(`[href="/opportunities/${crossKind.result.opportunityId}"]`) });
        await row.getByRole('button', { name: '拉黑此类', exact: true }).click();
        assert.equal(await page.locator('#opportunityRejectBlacklist').isChecked(), true);
        await page.locator('#cancelOpportunityRejectBtn').click();
        await row.getByRole('button', { name: '不适合', exact: true }).click();
        assert.equal(await page.locator('#opportunityRejectBlacklist').isChecked(), false);
        await page.locator('#cancelOpportunityRejectBtn').click();
        await row.locator('.inbox-title').click();
        await page.locator('#opportunityDetailBody').getByRole('button', { name: '拉黑此类', exact: true }).click();
        assert.equal(await page.locator('#opportunityRejectBlacklist').isChecked(), true);
        await page.locator('#cancelOpportunityRejectBtn').click();
        await page.goto(`${base}/#manage`);
        await page.evaluate(() => appendCrawlDoneSummary({ sources: [{ mode: 'analyze', processed: 2, blacklistBlocked: 2 }] }));
        await page.getByRole('link', { name: '黑名单拦截 2 条' }).click();
        const recent = page.locator('#recentBlacklistHits');
        assert.equal(await recent.getByRole('link', { name: afterBrief.post.title }).getAttribute('href'), new URL(afterBrief.post.url).href);
        const entryDetails = page.locator(`details[data-blacklist-id="${id}"]`);
        await entryDetails.locator('summary').click();
        await entryDetails.getByRole('link', { name: atThreshold.post.title }).waitFor();
        await entryDetails.getByRole('button', { name: '撤销此黑名单条目' }).first().click();
        await page.getByText('已撤销', { exact: true }).waitFor();
      } finally { await browser.close(); }
    } else {
      assert.equal((await fetch(`${base}/api/opportunity-blacklist/${id}/revoke`, { method: 'POST' })).status, 200);
    }
    assert.equal((await blacklistRows())[0].enabled, 0);
    const afterRevoke = await runCandidate('撤销后恢复', [1, 0], [0, 1]);
    assert.equal(afterRevoke.result.status, 'accepted');
    assert.equal(briefs, briefsBefore + 4);
    assert.equal((await blacklistRows())[0].hit_count, 2);
    assert.equal((await detail()).label, 'rejected');

    // Seed the old row shape, then upgrade it from its saved signal without changing historical vectors.
    const legacyId = crossKind.result.opportunityId;
    assert.ok(db.blacklistOpportunity(legacyId, 'fixture', 'reach', [[1, 0]], [1, 0]));
    const originalAnchors = db.getBlacklistBuyerSignals(legacyId);
    const different = { ...paid, task: '给商品图片批量去背景' };
    const paraphrase = { ...pain, task: '核查电商平台结算明细' };
    const encoded = [];
    const taskEmbed = async (text) => {
      encoded.push(text);
      if (text === different.task) return [0, 1];
      if (text === paraphrase.task) return [9, 2];
      return [1, 0];
    };
    const unrelated = await intakeSinglePost(input(add(sourceC, '同角色不同主任务'), [pain, different], { embed: taskEmbed }));
    assert.equal(unrelated.status, 'accepted');
    assert.ok(encoded.includes(pain.task) && encoded.includes(different.task));
    assert.deepEqual(db.getBlacklistBuyerSignals(legacyId), originalAnchors);
    assert.equal((await blacklistRows()).find((row) => row.opportunity_id === legacyId).legacy_matching, 0);
    assert.deepEqual(await get(`/opportunity-blacklist/${legacyId}/hits`), []);
    const equivalent = await intakeSinglePost(input(add(sourceC, '同需求不同表述'), [paraphrase], { embed: taskEmbed }));
    assert.equal(equivalent.status, 'blacklisted');
    assert.ok(encoded.includes(paraphrase.task));
    assert.equal((await get(`/opportunity-blacklist/${legacyId}/hits`))[0].stage, 'before_brief');
    assert.ok(db.revokeOpportunityBlacklist(legacyId));
    assert.equal(await createBlacklistEntry(db.getOpportunityById(id), 'fixture', 'reach', taskEmbed), null);
    assert.equal((await blacklistRows()).find((row) => row.opportunity_id === id).legacy_matching, 0);
    const newEntryMatch = await intakeSinglePost(input(add(sourceC, '新版条目匹配'), [paraphrase], { embed: taskEmbed }));
    assert.equal(newEntryMatch.status, 'blacklisted');
  } finally { server.close(); }
  console.log('Single-post intake, blacklist, dynamic feed and live reference assertions passed.');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

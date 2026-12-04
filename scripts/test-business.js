const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createStore } = require('../business/store');
const { createIntake } = require('../business/intake');
const { captureOriginal, cleanedText, validateExtraction } = require('../business/extractor');

async function test() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE seen_urls(url,source_id,page_id,status,discovered_at); CREATE TABLE posts(url,analysis_status);
    INSERT INTO seen_urls VALUES ('https://feed.test/a',1,3,'observing',0)`);
  const store = createStore(db);
  createStore(db);
  const url = 'https://feed.test/a';
  const source = { id: 1, name: 'Feed', analysis_type: 'mixed' };
  const raw = '<article><p>LetterDesk charges $19 per month and has 120 users.</p><a href="https://letterdesk.example/">Official website</a><a href="https://github.com/example">Official website</a><a href="/redirect">Visit</a><a href="javascript:alert(1)">Official website</a></article>';
  const quote = 'LetterDesk charges $19 per month and has 120 users.';
  const project = { name: 'LetterDesk', quote, website_url: 'https://letterdesk.example/', verified: true, facts: [
    { field: 'pricing', value: '$19', quote }, { field: 'users', value: '120 users', quote },
    { field: 'users', value: '20,000', quote }, { field: 'revenue', value: '$10k', quote: 'Made $10k' },
  ] };
  const snap = { ...captureOriginal(raw, url), text: cleanedText(raw) + 'Made $10k' };
  assert.equal(snap.candidates.length, 2);
  assert.deepEqual(validateExtraction({ projects: [project] }, snap)[0].evidence.map(e => e.value), ['LetterDesk', '$19', '120 users']);
  assert.equal(validateExtraction({ projects: [{...project, website_url: 'https://github.com/example'}] }, snap)[0].websiteUrl, null);
  assert.equal(validateExtraction({ projects: [{...project, website_url: 'https://invented.test/'}] }, snap)[0].websiteUrl, null);
  assert.equal(validateExtraction({ projects: [project, null] }, snap)[0].websiteUrl, null);
  assert.equal(captureOriginal('<a href="https://actual.test/">Visit website</a>', 'https://www.producthunt.com/p/a').candidates[0].eligible, false);
  let fetches = 0, calls = 0;
  const crawl = async () => { fetches++; return { rawContent: raw, pageUrl: url, title: 'LetterDesk' }; };
  const intake = createIntake({ store, crawl, preprocess: () => '<p>' + quote + '</p>', extract: async () => { calls++; return { projects: [project] }; } });
  const opts = { source, url, endpoint: { model: 'test' } };
  assert.deepEqual(store.due(source, 5, 0, { pageId: 3 }).map(r => [r.business_due, r.demand_due]), [[1,1]]);
  const [result, duplicate] = await Promise.all([intake(opts), intake(opts)]);
  assert.equal(result.status, 'completed');
  assert.equal(duplicate.status, 'already_attempted');
  assert.equal(fetches, 1);
  assert.equal(calls, 1);
  const old = store.getExtraction(result.id);
  assert.ok(old.created_at > 1e12);
  assert.ok(old.text_snapshot.includes(quote));
  assert.equal((await intake({ ...opts, kind: 'snapshot', fromSnapshot: old })).status, 'completed');
  assert.equal(fetches, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM business_mentions').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM business_evidence').get().n, 6);
  assert.deepEqual(store.due(source, 5, 0).map(r => [r.business_due, r.demand_due]), [[0,1]]);
  assert.equal(store.due({ ...source, analysis_type: 'business' }, 5, 0).length, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM posts').get().n, 0);
  const failed = createIntake({ store, crawl, preprocess: () => quote, extract: async () => { throw new Error('secret'); } });
  const bad = { ...opts, url: 'https://feed.test/b' };
  const failure = await failed(bad);
  assert.equal(failure.status, 'failed');
  assert.equal(store.getExtraction(failure.id).error_code, 'extraction_failed');
  assert.equal((await intake(bad)).status, 'already_attempted');
  const controller = new AbortController();
  const canceled = { ...opts, url: 'https://feed.test/c', signal: controller.signal, loadPost: async () => { controller.abort(); return crawl(); } };
  await assert.rejects(intake(canceled), { name: 'AbortError' });
  assert.equal(db.prepare('SELECT status FROM business_extractions WHERE url=?').pluck().get(canceled.url), 'canceled');
  assert.equal((await intake({ ...canceled, signal: undefined })).status, 'already_attempted');
  const id = store.claim({ source, url: 'https://feed.test/d', kind: 'auto', model: 'test' });
  store.recoverInterrupted();
  assert.equal(store.getExtraction(id).error_code, 'interrupted');
  console.log('business intake tests passed');
}
test().catch(err => { console.error(err); process.exitCode = 1; });

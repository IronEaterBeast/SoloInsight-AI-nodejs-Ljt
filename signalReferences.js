const db = require('./db');
const config = require('./config');
const { encode, cosineSimilarity } = require('./vectorizer');
const { DAY, clusterOptions, isPaymentSignal } = require('./signalClusters');

const maxDays = Number(process.env.SIGNAL_REFERENCE_MAX_DAYS);
const referenceSince = (now = Date.now()) => Number.isFinite(maxDays) && maxDays > 0
  ? Math.max(0, now - maxDays * DAY) : 0;

const buildSignalVectorText = (row) => [row.role, row.task, row.tried].filter(Boolean).join('\n');

async function indexSignal(row, embed = encode) {
  if (row.vector) return row.vector;
  const vector = await embed(buildSignalVectorText(row));
  db.saveSignalReferenceVector(row.id, vector);
  return vector;
}

async function indexHistoricalSignals() {
  let afterId = 0;
  const since = referenceSince();
  for (let rows; (rows = db.getUnindexedSignals(afterId, since)).length;) {
    for (const row of rows) await indexSignal(row);
    afterId = rows.at(-1).id;
  }
}

function getSimilarDemandReferences(ids, includeLinks = false) {
  const results = new Map();
  if (!ids.length) return results;
  const { signals, fallback, posts } = db.getOpportunityReferenceAnchors(ids);
  const anchors = new Map(), excluded = new Map();
  for (const { opportunity_id, vector } of signals) {
    if (!vector) continue;
    if (!anchors.has(opportunity_id)) anchors.set(opportunity_id, []);
    anchors.get(opportunity_id).push(vector);
  }
  for (const { opportunity_id, vector } of fallback) {
    if (vector && !anchors.has(opportunity_id)) anchors.set(opportunity_id, [vector]);
  }
  for (const { opportunity_id, post_id } of posts) {
    if (!excluded.has(opportunity_id)) excluded.set(opportunity_id, new Set());
    excluded.get(opportunity_id).add(post_id);
  }
  if (!anchors.size) return results;
  const corpus = db.getSignalCorpus(referenceSince(), { indexedBuyersOnly: true });
  const { similarity } = clusterOptions(config);
  for (const [id, vectors] of anchors) {
    const matches = new Map();
    for (const row of corpus) {
      if (!row.vector || excluded.get(id)?.has(row.post_id) || !vectors.some((vector) =>
        vector.length === row.vector.length && cosineSimilarity(vector, row.vector) >= similarity)) continue;
      const previous = matches.get(row.post_id);
      if (previous) previous.has_payment ||= isPaymentSignal(row);
      else matches.set(row.post_id, { id: row.post_id, source_id: row.source_id, source_name: row.source_name,
        url: row.url, title: row.title, crawled_at: row.crawled_at, has_payment: isPaymentSignal(row) });
    }
    const sources = new Set();
    let earliest = null, latest = null, paid = 0;
    for (const row of matches.values()) {
      if (row.source_id != null) sources.add(row.source_id);
      if (row.has_payment) paid++;
      earliest = earliest == null ? row.crawled_at : Math.min(earliest, row.crawled_at);
      latest = latest == null ? row.crawled_at : Math.max(latest, row.crawled_at);
    }
    results.set(id, { post_count: matches.size, source_count: sources.size, payment_post_count: paid,
      earliest_at: earliest, latest_at: latest, ...(includeLinks ? {
        posts: [...matches.values()].sort((a, b) => b.crawled_at - a.crawled_at || b.id - a.id),
      } : {}) });
  }
  return results;
}

module.exports = { buildSignalVectorText, indexSignal, indexHistoricalSignals, getSimilarDemandReferences };

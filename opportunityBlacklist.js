const db = require('./db');
const { encode, cosineSimilarity, buildOpportunityVectorText } = require('./vectorizer');
const { buildSignalVectorText } = require('./signalReferences');

const configuredThreshold = Number(process.env.OPPORTUNITY_BLACKLIST_SIMILARITY);
const threshold = configuredThreshold > 0 && configuredThreshold <= 1 ? configuredThreshold : 0.80;
const isVector = (vector) => Array.isArray(vector) && vector.length > 0 && vector.every(Number.isFinite) && vector.some(Boolean);

function recordBlacklistMatch(kind, vectors, minimum = threshold) {
  const candidates = vectors.filter(isVector);
  if (!candidates.length) return null;
  let best = null;
  for (const entry of db.getActiveOpportunityBlacklist()) {
    const anchors = kind === 'signal' ? JSON.parse(entry.signal_vectors) : [JSON.parse(entry.opportunity_vector)];
    for (const anchor of anchors.filter(isVector)) {
      for (const candidate of candidates) {
        if (candidate.length !== anchor.length) continue;
        const similarity = cosineSimilarity(candidate, anchor);
        if (similarity >= minimum && (!best || similarity > best.similarity)) {
          best = { opportunityId: entry.opportunity_id, similarity };
        }
      }
    }
  }
  return best && db.recordOpportunityBlacklistHit(best.opportunityId) ? best : null;
}

async function createBlacklistEntry(opportunity, reason, tag, embed = encode) {
  const signals = db.getBlacklistBuyerSignals(opportunity.id);
  const vectorize = async (text) => {
    try {
      const vector = await embed(text);
      return isVector(vector) ? vector : null;
    } catch (err) {
      console.warn(`[黑名单] 本地向量不可用：${err.name}`);
      return null;
    }
  };
  const opportunityVector = db.getOpportunityVector(opportunity.id) || await vectorize(buildOpportunityVectorText(opportunity));
  const signalVectors = [];
  for (const row of signals) {
    const vector = row.vector || await vectorize(buildSignalVectorText(row));
    if (vector) signalVectors.push(vector);
  }
  if (!signalVectors.length && !opportunityVector) return 'blacklist_vectors_unavailable';
  return db.blacklistOpportunity(opportunity.id, reason, tag, signalVectors, opportunityVector) ? null : 'opportunity_not_found';
}

module.exports = { createBlacklistEntry, recordBlacklistMatch };

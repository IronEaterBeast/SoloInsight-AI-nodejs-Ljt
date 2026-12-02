const db = require('./db');
const { encode, cosineSimilarity, buildOpportunityVectorText } = require('./vectorizer');
const { buildSignalVectorText } = require('./signalReferences');
const { isPaymentSignal } = require('./signalClusters');
const { isStrongBuyer } = require('./demandBrief');

const configuredThreshold = Number(process.env.OPPORTUNITY_BLACKLIST_SIMILARITY);
const threshold = configuredThreshold > 0 && configuredThreshold <= 1 ? configuredThreshold : null;
const TASK_THRESHOLD = 0.85;
const LEGACY_THRESHOLD = 0.80;
const isVector = (vector) => Array.isArray(vector) && vector.length > 0 && vector.every(Number.isFinite) && vector.some(Boolean);
const taskText = (row) => row?.task?.trim();
const selectBriefTrigger = (signals) => signals.find(isPaymentSignal) || signals.find(isStrongBuyer);
const selectBlacklistAnchor = (signals) => signals.find((row) => row.cluster_anchor) || selectBriefTrigger(signals) || signals[0];

async function vectorize(text, embed) {
  if (!text) return null;
  try {
    const vector = await embed(text);
    return isVector(vector) ? vector : null;
  } catch (err) {
    console.warn(`[黑名单] 本地向量不可用：${err.name}`);
    return null;
  }
}

// Share in-flight upgrades and avoid retrying a failed model load for every post.
const upgrades = new Map();
function upgradeLegacyEntry(entry, embed) {
  const id = entry.opportunity_id;
  if (upgrades.get(id)?.blockedAt === entry.blocked_at) return upgrades.get(id).promise;
  const promise = (async () => {
    const signals = db.getBlacklistBuyerSignals(id);
    const vector = await vectorize(taskText(selectBlacklistAnchor(signals)), embed);
    if (!vector) return false;
    db.saveBlacklistTaskVector(entry, vector);
    return true;
  })().then((upgraded) => {
    if (!upgraded) return;
    if (upgrades.get(id)?.promise === promise) upgrades.delete(id);
  }, (err) => {
    if (upgrades.get(id)?.promise === promise) upgrades.delete(id);
    throw err;
  });
  upgrades.set(id, { blockedAt: entry.blocked_at, promise });
  return promise;
}

function matchEntries(entries, post, stage, getVectors, onMatch) {
  let best = null, highest = null;
  for (const entry of entries) {
    const { anchors, candidates, minimum } = getVectors(entry);
    for (const anchor of anchors.filter(isVector)) {
      for (const candidate of candidates) {
        if (candidate.length !== anchor.length) continue;
        const similarity = cosineSimilarity(candidate, anchor);
        if (highest == null || similarity > highest) highest = similarity;
        if (similarity >= minimum && (!best || similarity > best.similarity)) {
          best = { opportunityId: entry.opportunity_id, similarity };
        }
      }
    }
  }
  const hit = best && db.recordOpportunityBlacklistHit(best, post, stage) ? best : null;
  onMatch?.({ hit, highest, reason: !entries.length ? '无适用条目' : '无可比较向量' });
  return hit;
}

async function matchBlacklistBeforeBrief({ post, trigger, evidence, embed = encode, task, onMatch }) {
  const entries = db.getActiveOpportunityBlacklist();
  if (!entries.length) {
    onMatch?.({ reason: '无启用的条目' });
    return null;
  }
  for (const entry of entries) {
    task?.throwIfCanceled();
    if (!entry.task_vector_v1) await upgradeLegacyEntry(entry, embed);
  }
  task?.throwIfCanceled();
  const currentEntries = db.getActiveOpportunityBlacklist();
  const candidate = currentEntries.some((entry) => entry.task_vector_v1) ? await vectorize(taskText(trigger), embed) : null;
  task?.throwIfCanceled();
  const legacyCandidates = evidence.filter((row) => row.side === 'buyer').map((row) => row.vector).filter(isVector);
  return matchEntries(db.getActiveOpportunityBlacklist(), post, 'before_brief', (entry) => entry.task_vector_v1 ? {
    anchors: [JSON.parse(entry.task_vector_v1)], candidates: candidate ? [candidate] : [], minimum: threshold ?? TASK_THRESHOLD,
  } : {
    anchors: JSON.parse(entry.signal_vectors), candidates: legacyCandidates, minimum: threshold ?? LEGACY_THRESHOLD,
  }, onMatch);
}

function matchBlacklistAfterBrief(post, vector, onMatch) {
  if (!isVector(vector)) {
    onMatch?.({ reason: '机会向量不可用' });
    return null;
  }
  // Full-brief matching is only for entries with no task vector. Broad brief text can otherwise override a task mismatch.
  const entries = db.getActiveOpportunityBlacklist().filter((entry) => !entry.task_vector_v1);
  return matchEntries(entries, post, 'after_brief', (entry) => ({
    anchors: [JSON.parse(entry.opportunity_vector)], candidates: [vector], minimum: threshold ?? LEGACY_THRESHOLD,
  }), onMatch);
}

async function createBlacklistEntry(opportunity, reason, tag, embed = encode) {
  const signals = db.getBlacklistBuyerSignals(opportunity.id);
  const taskVector = await vectorize(taskText(selectBlacklistAnchor(signals)), embed);
  const signalVectors = [];
  let opportunityVector = db.getOpportunityVector(opportunity.id);
  for (const row of signals) {
    const vector = row.vector || (!taskVector && await vectorize(buildSignalVectorText(row), embed));
    if (vector) signalVectors.push(vector);
  }
  if (!taskVector && !opportunityVector) opportunityVector = await vectorize(buildOpportunityVectorText(opportunity), embed);
  if (!taskVector && !signalVectors.length && !opportunityVector) return 'blacklist_vectors_unavailable';
  upgrades.delete(opportunity.id);
  return db.blacklistOpportunity(opportunity.id, reason, tag, signalVectors, opportunityVector, taskVector) ? null : 'opportunity_not_found';
}

module.exports = { createBlacklistEntry, selectBriefTrigger, matchBlacklistBeforeBrief, matchBlacklistAfterBrief };

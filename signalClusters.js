const { cosineSimilarity } = require('./vectorizer');
const DAY = 86400000;
const isPaymentSignal = ({ type }) => type === 'spend' || type === 'paid_request';

function clusterOptions(config, now = Date.now()) {
  return { similarity: Math.max(0, Math.min(1, config.SIGNAL_CLUSTER_SIMILARITY)),
    minPosts: Math.max(1, Math.floor(config.SIGNAL_CLUSTER_MIN_POSTS)),
    minSources: Math.max(1, Math.floor(config.SIGNAL_CLUSTER_MIN_SOURCES)), now };
}

function weekKey(now = Date.now()) {
  const localDay = Math.floor((now + 8 * 3600000) / DAY);
  return (localDay - ((localDay + 3) % 7)) * DAY - 8 * 3600000;
}

function clusterSignals(signals, { similarity, minPosts, minSources, now = Date.now() }) {
  const groups = [];
  for (const signal of [...signals].sort((a, b) => a.id - b.id)) {
    let best = null, bestScore = -Infinity;
    for (const group of groups) {
      const score = cosineSimilarity(group.vector, signal.vector);
      if (score > bestScore) { best = group; bestScore = score; }
    }
    if (best && bestScore >= similarity) {
      best.signals.push(signal);
      best.vector = best.vector.map((n, i) => n + (signal.vector[i] - n) / best.signals.length);
    } else groups.push({ vector: signal.vector, signals: [signal] });
  }
  return groups.map(({ signals: members }) => {
    const posts = new Set(members.map((item) => item.post_id));
    const countPosts = (predicate) => new Set(members.filter(predicate).map((item) => item.post_id)).size;
    const sources = new Map();
    for (const item of members) {
      if (item.source_id == null) continue;
      if (!sources.has(item.source_id)) sources.set(item.source_id, { source_id: item.source_id, name: item.source_name, posts: new Set() });
      sources.get(item.source_id).posts.add(item.post_id);
    }
    const recent = countPosts((item) => item.crawled_at >= weekKey(now)) / posts.size;
    const spend = countPosts(isPaymentSignal);
    const dissatisfaction = countPosts((item) => item.type === 'tool_dissatisfaction');
    const mature = countPosts((item) => item.alternative === 'mature');
    const partial = new Set(members.filter((item) => item.alternative === 'partial').map((item) => item.post_id));
    for (const item of members) if (item.alternative === 'mature') partial.delete(item.post_id);
    const alternatives = (mature + partial.size * 0.5) / posts.size;
    const seed = members[0];
    return {
      anchor: seed.id, role: seed.role, task: seed.task, evidence_count: members.length, post_count: posts.size,
      sources: [...sources.values()].map(({ posts, ...source }) => ({ ...source, post_count: posts.size })),
      recent, spend, dissatisfaction, alternatives,
      score: Number((3 * Math.log2(1 + posts.size) + 2 * Math.log2(1 + sources.size) + 3 * recent + 2 * Math.log2(1 + spend) + Math.log2(1 + dissatisfaction) - 3 * alternatives).toFixed(2)),
      eligible: posts.size >= minPosts && sources.size >= minSources,
      signal_ids: members.map((item) => item.id),
    };
  }).sort((a, b) => b.score - a.score || a.anchor - b.anchor);
}

function selectEvidence(members, limit = 20) {
  const ordered = [...members].sort((a, b) => Number(isPaymentSignal(b)) - Number(isPaymentSignal(a)) || a.id - b.id);
  const result = [], posts = new Set(), ids = new Set();
  for (const item of ordered) if (!posts.has(item.post_id) && result.length < limit) {
    result.push(item); posts.add(item.post_id); ids.add(item.id);
  }
  return [...result, ...ordered.filter((item) => !ids.has(item.id))].slice(0, limit);
}

module.exports = { DAY, weekKey, clusterOptions, clusterSignals, selectEvidence, isPaymentSignal };

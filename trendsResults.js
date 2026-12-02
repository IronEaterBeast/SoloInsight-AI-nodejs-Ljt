const WINDOWS = [7, 30, 90, 365];
const DAY = 86_400_000;
const BEIJING_OFFSET = 8 * 3600_000;
const normalize = (text) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const calendarDay = (now) => new Date(now + BEIJING_OFFSET).toISOString().slice(0, 10);
const windowDates = (days, now) => {
  const midnight = Date.parse(calendarDay(now));
  return [new Date(midnight - days * DAY), new Date(midnight - DAY)].map((date) => date.toISOString().slice(0, 10));
};

function parseRising(task) {
  if (task.status_code !== 20000) throw new Error('任务尚未成功完成');
  if (task.result != null && !Array.isArray(task.result)) throw new Error('无法识别 Trends 结果结构');
  const rows = new Map();
  for (const result of task.result || []) {
    if (result.items != null && !Array.isArray(result.items)) throw new Error('无法识别 Trends 项目结构');
    for (const item of result.items || []) {
      if (item.type !== 'google_trends_queries_list') continue;
      const rising = item.data?.rising;
      if (rising == null) continue;
      if (!Array.isArray(rising)) throw new Error('无法识别 rising 列表');
      for (const entry of rising) {
        if (typeof entry?.query !== 'string' || !normalize(entry.query)) continue;
        const value = entry.value;
        if (typeof value !== 'string' && !Number.isFinite(value)) continue;
        const text = String(value).trim();
        if (!text) continue;
        const breakout = /^breakout$/i.test(text);
        const numeric = text.replace(/[,%\s]/g, '');
        const growth = /^\+?\d+(?:\.\d+)?$/.test(numeric) && Number.isFinite(Number(numeric)) ? Number(numeric) : null;
        const score = breakout ? 100 : growth == null ? 0 : Math.min(99, Math.round(25 * Math.log10(1 + growth)));
        const key = normalize(entry.query);
        if (!rows.has(key) || rows.get(key).score < score) {
          rows.set(key, { key, query: entry.query.trim(), value: text, growth, breakout: Number(breakout), score });
        }
      }
    }
  }
  return [...rows.values()];
}

const stopWords = new Set('buy buying where to for the a an of in on and how can i'.split(' '));
const terms = (key) => new Set((key.match(/[\p{L}\p{N}]+/gu) || []).filter((word) => !stopWords.has(word)));
function clusterCandidates(rows) {
  const groups = [];
  for (const row of rows) {
    const tokens = terms(row.query_key);
    const match = groups.find((group) => {
      const shared = [...tokens].filter((token) => group.tokens.has(token)).length;
      return shared >= 2 && shared / (tokens.size + group.tokens.size - shared) >= 2 / 3;
    });
    if (match) match.members.push(row);
    else groups.push({ title: row.query, score: row.score, tokens, members: [row] });
  }
  return groups.slice(0, 30).map(({ tokens, ...candidate }) => candidate);
}

module.exports = { WINDOWS, calendarDay, windowDates, normalize, parseRising, clusterCandidates };

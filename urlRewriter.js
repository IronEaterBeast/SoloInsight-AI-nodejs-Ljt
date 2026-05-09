const db = require('./db');
const { parseRegexPattern } = require('./regexPattern');

function buildGlobalRegex(pattern) {
  return parseRegexPattern(pattern, 'g');
}

function isValidAbsoluteUrl(url) {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch (err) {
    return false;
  }
}

function applyUrlReplaceRules(url, rules) {
  let rewrittenUrl = String(url || '').trim();
  let matchedRuleCount = 0;

  for (const rule of rules || []) {
    if (rule.is_active === 0) continue;

    try {
      const regex = buildGlobalRegex(rule.pattern || '');
      const before = rewrittenUrl;
      rewrittenUrl = rewrittenUrl.replace(regex, String(rule.replacement ?? ''));
      if (rewrittenUrl !== before) {
        matchedRuleCount += 1;
      }
    } catch (err) {
      console.error('[URL替换规则] 执行失败:', err);
    }
  }

  return {
    originalUrl: url,
    url: rewrittenUrl,
    valid: isValidAbsoluteUrl(rewrittenUrl),
    matchedRuleCount,
  };
}

function rewriteUrls(urls, sourceId) {
  const rules = db.getUrlReplaceRules(sourceId);
  const seen = new Set();
  const results = [];

  for (const url of urls || []) {
    const result = applyUrlReplaceRules(url, rules);
    if (!result.valid || seen.has(result.url)) continue;
    seen.add(result.url);
    results.push(result.url);
  }

  return results;
}

function testUrlReplaceRules(urls, rules) {
  return (urls || []).map((url) => applyUrlReplaceRules(url, rules));
}

module.exports = {
  applyUrlReplaceRules,
  rewriteUrls,
  testUrlReplaceRules,
};

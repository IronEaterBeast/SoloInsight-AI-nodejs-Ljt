const db = require('./db');
const { parseRegexPattern } = require('./regexPattern');

function matchRule(url, rule) {
  const pattern = rule.pattern || '';

  try {
    return parseRegexPattern(pattern).test(url);
  } catch (err) {
    console.error('[URL规则] 匹配失败:', err);
    return false;
  }
}

function isValidPostUrl(url, rules) {
  const activeRules = (rules || []).filter((rule) => rule.is_active !== 0);
  const excludeRules = activeRules.filter((rule) => rule.rule_type === 'exclude');
  const includeRules = activeRules.filter((rule) => rule.rule_type === 'include');

  for (const rule of excludeRules) {
    if (matchRule(url, rule)) {
      return false;
    }
  }

  if (includeRules.length === 0) {
    return true;
  }

  return includeRules.some((rule) => matchRule(url, rule));
}

function filterUrls(urls, sourceId) {
  const rules = db.getUrlRules(sourceId);
  return (urls || []).filter((url) => isValidPostUrl(url, rules));
}

function testUrlRules(urls, rules) {
  const activeRules = (rules || []).filter((rule) => rule.is_active !== 0);
  const excludeRules = activeRules.filter((rule) => rule.rule_type === 'exclude');
  const includeRules = activeRules.filter((rule) => rule.rule_type === 'include');

  return (urls || []).map((url) => {
    const matchedExclude = excludeRules.find((rule) => matchRule(url, rule));
    if (matchedExclude) {
      return {
        url,
        passed: false,
        matchedRule: matchedExclude,
      };
    }

    if (includeRules.length === 0) {
      return {
        url,
        passed: true,
        matchedRule: null,
      };
    }

    const matchedInclude = includeRules.find((rule) => matchRule(url, rule));
    return {
      url,
      passed: Boolean(matchedInclude),
      matchedRule: matchedInclude || null,
    };
  });
}

module.exports = {
  isValidPostUrl,
  filterUrls,
  testUrlRules,
};

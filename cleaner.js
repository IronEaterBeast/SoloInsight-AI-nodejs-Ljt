const cheerio = require('cheerio');
const db = require('./db');

function cleanHtml(htmlContent, rules) {
  const $ = cheerio.load(htmlContent || '');
  const activeRules = (rules || []).filter((rule) => rule.is_active !== 0);
  const contentRootRules = activeRules.filter((rule) => rule.rule_type === 'content_root' && rule.pattern);
  let scope = $.root();

  if (contentRootRules.length > 0) {
    const fragments = [];

    for (const rule of contentRootRules) {
      try {
        $(rule.pattern).each((_, element) => {
          fragments.push($.html(element));
        });
      } catch (err) {
        console.error('[清洗规则] 正文区域选择器失败:', err);
      }
    }

    if (fragments.length === 0) {
      return '';
    }

    const scoped = cheerio.load(fragments.join('\n'));
    scope = scoped.root();
    return cleanScopedText(scoped, scope, activeRules);
  }

  return cleanScopedText($, scope, activeRules);
}

function cleanScopedText($, scope, activeRules) {
  for (const rule of activeRules) {
    const pattern = rule.pattern || '';

    if (!pattern) continue;
    if (rule.rule_type === 'content_root') continue;

    if (rule.rule_type === 'css_selector') {
      try {
        scope.find(pattern).remove();
      } catch (err) {
        console.error('[清洗规则] CSS选择器失败:', err);
      }
    }

    if (rule.rule_type === 'keyword') {
      scope.find('*').each((_, element) => {
        const node = $(element);
        if (node.text().includes(pattern)) {
          node.remove();
        }
      });
    }
  }

  return scope.text()
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncateContent(text, maxChars) {
  if (!text || text.length <= maxChars) {
    return text || '';
  }

  const sliced = text.slice(0, maxChars);
  const sentenceEnd = Math.max(
    sliced.lastIndexOf('。'),
    sliced.lastIndexOf('.'),
    sliced.lastIndexOf('\n'),
  );

  if (sentenceEnd > Math.floor(maxChars * 0.6)) {
    return `${sliced.slice(0, sentenceEnd + 1).trim()}...`;
  }

  return `${sliced.trim()}...`;
}

function preprocess(htmlContent, sourceId, maxChars) {
  const rules = db.getCleanRules(sourceId);
  const cleaned = cleanHtml(htmlContent, rules);
  return truncateContent(cleaned, maxChars);
}

module.exports = {
  cleanHtml,
  truncateContent,
  preprocess,
};

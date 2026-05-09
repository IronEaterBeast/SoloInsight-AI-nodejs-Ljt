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

function normalizeText(scope) {
  return scope.text()
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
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

  return normalizeText(scope);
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

function debugCleanHtml(htmlContent, rules, maxChars) {
  const $ = cheerio.load(htmlContent || '');
  const activeRules = (rules || []).filter((rule) => rule.is_active !== 0);
  const contentRootRules = activeRules.filter((rule) => rule.rule_type === 'content_root' && rule.pattern);
  const cssRules = activeRules.filter((rule) => rule.rule_type === 'css_selector' && rule.pattern);
  const keywordRules = activeRules.filter((rule) => rule.rule_type === 'keyword' && rule.pattern);
  const steps = [];

  steps.push({
    name: '采集原始内容',
    description: '打开页面后从 body 采集到的原始 HTML。',
    text: $('body').html() || '',
  });

  let scoped = $;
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
      steps.push({
        name: 'content_root 后',
        description: '启用了 content_root，但没有匹配到正文区域。',
        text: '',
      });
      steps.push({
        name: 'css_selector 后',
        description: 'content_root 未匹配，后续规则没有可处理内容。',
        text: '',
      });
      steps.push({
        name: 'keyword 后',
        description: 'content_root 未匹配，后续规则没有可处理内容。',
        text: '',
      });
      steps.push({
        name: '截断后最终结果',
        description: `按最大字符数 ${maxChars} 截断后的最终内容。`,
        text: '',
      });
      return steps;
    }

    scoped = cheerio.load(fragments.join('\n'));
    scope = scoped.root();
  }

  steps.push({
    name: 'content_root 后',
    description: contentRootRules.length > 0 ? '只保留 content_root 匹配到的正文区域 HTML。' : '未启用 content_root，继续使用整页 body HTML。',
    text: contentRootRules.length > 0 ? scoped.root().html() : ($('body').html() || ''),
  });

  for (const rule of cssRules) {
    try {
      scope.find(rule.pattern).remove();
    } catch (err) {
      console.error('[清洗规则] CSS选择器失败:', err);
    }
  }
  steps.push({
    name: 'css_selector 后',
    description: '删除 css_selector 匹配到的元素后的 HTML。',
    text: scoped.root().html() || '',
  });

  for (const rule of keywordRules) {
    scope.find('*').each((_, element) => {
      const node = scoped(element);
      if (node.text().includes(rule.pattern)) {
        node.remove();
      }
    });
  }
  const cleaned = normalizeText(scope);
  steps.push({
    name: 'keyword 后',
    description: '删除包含 keyword 的元素后的 HTML。',
    text: scoped.root().html() || '',
  });
  steps.push({
    name: '截断后最终结果',
    description: `提取纯文本并按最大字符数 ${maxChars} 截断后的最终内容。`,
    text: truncateContent(cleaned, maxChars),
  });

  return steps;
}

module.exports = {
  cleanHtml,
  debugCleanHtml,
  truncateContent,
  preprocess,
};

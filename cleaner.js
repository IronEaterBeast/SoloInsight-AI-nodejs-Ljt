const cheerio = require('cheerio');
const db = require('./db');

const NOISE_TAGS = [
  'script', 'style', 'link', 'meta', 'iframe', 'noscript', 'svg', 'canvas',
  'img', 'picture', 'video', 'audio', 'source', 'button', 'input', 'textarea',
  'select', 'option', 'form', 'nav', 'header', 'footer', 'aside',
];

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
    return cleanScopedHtml(scoped, scope, activeRules);
  }

  return cleanScopedHtml($, scope, activeRules);
}

function normalizeText($, scope) {
  const blockSelector = [
    'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt',
    'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
    'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
    'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
  ].join(',');

  scope.find(blockSelector).each((_, element) => {
    const node = $(element);
    node.before(' ');
    node.after(' ');
  });

  return scope.text()
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanScopedText($, scope, activeRules) {
  cleanScopedDom($, scope, activeRules);
  return normalizeText($, scope);
}

function cleanScopedHtml($, scope, activeRules) {
  cleanScopedDom($, scope, activeRules);
  removeNoiseTags(scope);
  stripAttributes(scope);
  simplifyHtmlStructure($, scope);
  return normalizeHtml($, scope);
}

function cleanScopedDom($, scope, activeRules) {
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
}

function removeNoiseTags(scope) {
  scope.find(NOISE_TAGS.join(',')).remove();
}

function stripAttributes(scope) {
  scope.find('*').each((_, element) => {
    if (element.attribs) {
      element.attribs = {};
    }
  });
}

function cleanupTextNodes($, scope) {
  scope.find('*').contents().each((_, node) => {
    if (node.type === 'comment') {
      $(node).remove();
      return;
    }

    if (node.type === 'text') {
      const text = String(node.data || '').replace(/\s+/g, ' ');
      if (!text.trim()) {
        $(node).remove();
      } else {
        node.data = text;
      }
    }
  });
}

function removeTextlessTags($, scope) {
  [...scope.find('*').get()].reverse().forEach((element) => {
    const node = $(element);
    const tagName = String(element.name || '').toLowerCase();
    if (tagName === 'html' || tagName === 'body') return;
    if (!node.text().trim()) {
      node.remove();
    }
  });
}

function collapseShellTags($, scope) {
  let changed = false;

  scope.find('*').each((_, element) => {
    const tagName = String(element.name || '').toLowerCase();
    if (tagName === 'html' || tagName === 'body') return;

    const children = $(element).contents().toArray();
    if (children.length === 0) return;
    if (children.some((child) => child.type !== 'tag')) return;

    $(element).replaceWith($(element).contents());
    changed = true;
  });

  return changed;
}

function simplifyHtmlStructure($, scope) {
  cleanupTextNodes($, scope);
  removeTextlessTags($, scope);

  while (collapseShellTags($, scope)) {
    cleanupTextNodes($, scope);
    removeTextlessTags($, scope);
  }
}

function normalizeHtml($, scope) {
  cleanupTextNodes($, scope);

  const html = scope.find('body').length > 0 ? scope.find('body').html() : scope.html();

  return String(html || '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function truncateContent(text, maxChars) {
  if (!text || text.length <= maxChars) {
    return text || '';
  }

  if (/<[a-z][\s\S]*>/i.test(text)) {
    return truncateHtml(text, maxChars);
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

function truncateHtml(htmlContent, maxChars) {
  const $ = cheerio.load(htmlContent || '');
  let remaining = Math.max(0, Number(maxChars) || 0);
  let truncated = false;

  function visit(node) {
    if (remaining <= 0) {
      $(node).remove();
      truncated = true;
      return;
    }

    if (node.type === 'text') {
      const text = String(node.data || '');
      if (text.length > remaining) {
        node.data = `${text.slice(0, remaining).trimEnd()}...`;
        remaining = 0;
        truncated = true;
      } else {
        remaining -= text.length;
      }
      return;
    }

    if (node.children) {
      for (const child of [...node.children]) {
        visit(child);
      }
    }
  }

  $.root().contents().each((_, node) => visit(node));
  const output = normalizeHtml($, $.root());
  return truncated ? output : htmlContent;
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
  steps.push({
    name: 'keyword 后',
    description: '删除包含 keyword 的元素后的 HTML。',
    text: scoped.root().html() || '',
  });
  removeNoiseTags(scope);
  stripAttributes(scope);
  simplifyHtmlStructure(scoped, scope);
  const cleaned = normalizeHtml(scoped, scope);
  steps.push({
    name: '截断后最终结果',
    description: `删除高噪音标签和属性，并按最大字符数 ${maxChars} 截断后的轻量 HTML。`,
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

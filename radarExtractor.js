const cheerio = require('cheerio');
const xpath = require('xpath');
const { DOMParser } = require('@xmldom/xmldom');

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
]);

function normalizeRadarName(name) {
  const base = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

  // Keep this conservative: only trim common wrappers and punctuation from edges.
  return base
    .replace(/^[\s"'`~!@#$%^&*()\-_=+\[\]{}|\\:;,.<>/?，。！？、；：“”‘’（）【】《》]+/, '')
    .replace(/[\s"'`~!@#$%^&*()\-_=+\[\]{}|\\:;,.<>/?，。！？、；：“”‘’（）【】《》]+$/, '')
    .trim();
}

function normalizeDisplayName(name) {
  return String(name || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function toAbsoluteUrl(href, pageUrl) {
  const rawHref = String(href || '').trim();
  if (!rawHref) return '';
  try {
    return new URL(rawHref, pageUrl || '').href;
  } catch (err) {
    return '';
  }
}

function normalizeRadarUrl(url) {
  const value = String(url || '').trim();
  if (!value) return '';

  try {
    const parsed = new URL(value);
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.hash = '';

    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();

    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    }

    return parsed.href;
  } catch (err) {
    return '';
  }
}

function toLinkItem(rawNameSource, href, pageUrl) {
  const raw_name = normalizeDisplayName(rawNameSource);
  const raw_url = toAbsoluteUrl(href, pageUrl);
  const normalized_url = normalizeRadarUrl(raw_url);

  return {
    raw_name,
    raw_url,
    normalized_url,
  };
}

function extractSelectedCssLinks(html, pageUrl, selector, diagnostics) {
  const $ = cheerio.load(String(html || ''));
  let nodes = [];
  try {
    nodes = $(selector).toArray();
  } catch (err) {
    diagnostics.selector_error = err.message;
    return [];
  }

  diagnostics.matched_nodes = nodes.length;
  const items = [];
  for (const node of nodes) {
    const selected = $(node);
    const link = String(node.tagName || '').toLowerCase() === 'a'
      ? selected
      : selected.find('a').first();
    if (!link.length) continue;

    const item = toLinkItem(link.text(), link.attr('href'), pageUrl);
    if (!item.normalized_url) continue;
    diagnostics.usable_links += 1;
    items.push(item);
  }
  return items;
}

function extractSelectedXpathLinks(html, pageUrl, selector, diagnostics) {
  let selectedNodes = [];
  try {
    const serializedHtml = cheerio.load(String(html || '')).xml();
    const document = new DOMParser({
      onError: () => {},
    }).parseFromString(serializedHtml, 'text/xml');
    selectedNodes = xpath.select(selector, document) || [];
  } catch (err) {
    diagnostics.selector_error = err.message;
    return [];
  }

  diagnostics.matched_nodes = selectedNodes.length;
  const items = [];
  for (const node of selectedNodes) {
    if (!node || node.nodeType !== 1) continue;
    const link = String(node.nodeName || '').toLowerCase() === 'a'
      ? node
      : xpath.select1('.//a', node);
    if (!link) continue;

    const href = link.getAttribute ? link.getAttribute('href') : '';
    const item = toLinkItem(link.textContent, href, pageUrl);
    if (!item.normalized_url) continue;
    diagnostics.usable_links += 1;
    items.push(item);
  }
  return items;
}

function dedupeByNormalizedUrl(items) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item.normalized_url || seen.has(item.normalized_url)) return false;
    seen.add(item.normalized_url);
    return true;
  });
}

function extractLegacyItems(html, pageUrl, rule, diagnostics) {
  const itemSelector = String(rule?.item_selector || '').trim();
  if (!itemSelector) return [];

  const nameSelector = String(rule?.name_selector || '').trim();
  const linkSelector = String(rule?.link_selector || '').trim();
  const attrName = String(rule?.attr_name || '').trim();
  const $ = cheerio.load(String(html || ''));
  let nodes = [];
  try {
    nodes = $(itemSelector).toArray();
  } catch (err) {
    diagnostics.selector_error = err.message;
    return [];
  }

  diagnostics.matched_nodes = nodes.length;
  const seen = new Set();
  const result = [];
  for (const itemNode of nodes) {
    const item = $(itemNode);
    let nameTarget = item;
    if (nameSelector) {
      try {
        const matched = item.find(nameSelector).first();
        if (matched.length > 0) nameTarget = matched;
      } catch (err) {
        // Preserve old rule behavior for malformed optional selectors.
      }
    }

    const rawNameSource = attrName ? (nameTarget.attr(attrName) ?? '') : nameTarget.text();
    let href = '';
    if (linkSelector) {
      try {
        href = String(item.find(linkSelector).first().attr('href') || '').trim();
      } catch (err) {
        href = '';
      }
    } else if (String(nameTarget.get(0)?.tagName || '').toLowerCase() === 'a') {
      href = String(nameTarget.attr('href') || '').trim();
    }

    const extracted = toLinkItem(rawNameSource, href, pageUrl);
    if (!extracted.raw_name) continue;
    if (extracted.normalized_url) diagnostics.usable_links += 1;
    const key = extracted.normalized_url || `${extracted.raw_name}\n${extracted.raw_url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(extracted);
  }
  return result;
}

function extractRadarItems(html, pageUrl, rule, diagnostics = {}) {
  diagnostics.matched_nodes = 0;
  diagnostics.usable_links = 0;
  diagnostics.selector_error = '';

  const selectorText = String(rule?.selector_text || '').trim();
  if (!selectorText) {
    return extractLegacyItems(html, pageUrl, rule, diagnostics);
  }

  const selectorType = String(rule?.selector_type || 'css').trim().toLowerCase();
  const items = selectorType === 'xpath'
    ? extractSelectedXpathLinks(html, pageUrl, selectorText, diagnostics)
    : extractSelectedCssLinks(html, pageUrl, selectorText, diagnostics);
  return dedupeByNormalizedUrl(items);
}

module.exports = {
  extractRadarItems,
  normalizeRadarName,
  normalizeRadarUrl,
};

const cheerio = require('cheerio');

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

function extractRadarItems(html, pageUrl, rule) {
  const itemSelector = String(rule?.item_selector || '').trim();
  if (!itemSelector) return [];

  const nameSelector = String(rule?.name_selector || '').trim();
  const linkSelector = String(rule?.link_selector || '').trim();
  const attrName = String(rule?.attr_name || '').trim();
  const $ = cheerio.load(String(html || ''));

  let items = [];
  try {
    items = $(itemSelector).toArray();
  } catch (err) {
    return [];
  }

  const seen = new Set();
  const result = [];

  for (const itemNode of items) {
    const item = $(itemNode);
    let nameTarget = item;

    if (nameSelector) {
      try {
        const matched = item.find(nameSelector).first();
        if (matched.length > 0) {
          nameTarget = matched;
        }
      } catch (err) {
        // Ignore malformed selector and fall back to item itself.
      }
    }

    const rawNameSource = attrName
      ? (nameTarget.attr(attrName) ?? '')
      : nameTarget.text();
    const raw_name = normalizeDisplayName(rawNameSource);
    if (!raw_name) continue;

    let href = '';
    if (linkSelector) {
      try {
        const linkNode = item.find(linkSelector).first();
        href = String(linkNode.attr('href') || '').trim();
      } catch (err) {
        href = '';
      }
    } else if (String(nameTarget.get(0)?.tagName || '').toLowerCase() === 'a') {
      href = String(nameTarget.attr('href') || '').trim();
    }

    const raw_url = toAbsoluteUrl(href, pageUrl);
    const dedupeKey = `${raw_name}\n${raw_url}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    result.push({
      raw_name,
      raw_url,
    });
  }

  return result;
}

module.exports = {
  extractRadarItems,
  normalizeRadarName,
};


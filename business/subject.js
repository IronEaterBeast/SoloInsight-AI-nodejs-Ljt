// A missing anchor is a reason to abstain, not evidence that a product does not exist.
const phHost = /(?:^|\.)producthunt\.com$/i;
const words = value => [...(value || '').normalize('NFKC').toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)];
const keyOf = value => words(value).map(token => token[0]).join(' ');

function subjectAnchor(name, title, pageUrl, heading) {
  const key = keyOf(name);
  if (!key) return false;
  let page;
  try { page = new URL(pageUrl); } catch { /* Some old snapshots lack the final URL. */ }
  if (page && phHost.test(page.hostname)) {
    const slug = /^\/(?:products|posts)\/([^/]+)(?:\/|$)/i.exec(page.pathname)?.[1];
    if (!slug) return false;
    try { return keyOf(decodeURIComponent(slug)) === key; } catch { return false; }
  }
  // Use the main H1 in preference to the browser title (which can contain navigation/branding).
  const headline = (heading || title || '').normalize('NFKC').trim().toLowerCase();
  if (/\b(?:vs|versus|alternatives?|compar(?:e|es|ed|ison|ing)|roundup|sponsor(?:s|ed|ship)?|recommendations?)\b/.test(headline)) return false;
  const lead = headline.replace(/^(?:(?:how|why|meet|introducing) |(?:i|we) (?:built|launched|made) )/, '');
  const tokens = words(lead);
  const count = key.split(' ').length;
  if (tokens.slice(0, count).map(token => token[0]).join(' ') !== key) return false;
  const last = tokens[count - 1];
  const suffix = lead.slice(last.index + last[0].length).trim();
  // Require a title separator or recognizable predicate, not merely a name prefix.
  return !suffix || /^[:|–—]|^-\s/.test(suffix) || /^(?:is|helps|offers|allows|lets|launch(?:es|ed)?|introduces|appears|charges|reports|founder|interview|review|case study)\b/.test(suffix);
}

module.exports = { subjectAnchor };

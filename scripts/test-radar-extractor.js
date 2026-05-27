const assert = require('assert');
const {
  extractRadarItems,
  normalizeRadarName,
  normalizeRadarUrl,
} = require('../radarExtractor');

const html = `
<div class="market-links">
  <a href="/market/wow-gold?utm_source=news#offer">Gold</a>
  <a href="/market/diablo-4-gold">Gold</a>
  <a href="/market/wow-accounts">Accounts</a>
  <a href="/market/wow-accounts#duplicate">Accounts duplicate</a>
  <br><img src="/pixel.gif" alt="">
  <div class="wrapped"><a href="/market/albion-online-silver">Silver</a></div>
  <span class="without-link">No href here</span>
</div>
`;
const baseUrl = 'https://Marketplace.EXAMPLE/catalog/';

// CSS rules extract link identity: equal text does not merge different href values.
const cssResult = extractRadarItems(html, baseUrl, {
  selector_type: 'css',
  selector_text: '.market-links a[href]',
});
assert.strictEqual(cssResult.length, 4, 'duplicate normalized href should be removed');
assert.strictEqual(cssResult[0].raw_name, 'Gold');
assert.strictEqual(cssResult[1].raw_name, 'Gold');
assert.notStrictEqual(cssResult[0].normalized_url, cssResult[1].normalized_url);
assert.strictEqual(cssResult[0].normalized_url, 'https://marketplace.example/market/wow-gold');

// XPath rules use the same link-oriented extraction path.
const xpathResult = extractRadarItems(html, baseUrl, {
  selector_type: 'xpath',
  selector_text: '//a[starts-with(@href, "/market/")]',
});
assert.strictEqual(xpathResult.length, 4);
assert.deepStrictEqual(
  xpathResult.map((item) => item.normalized_url),
  cssResult.map((item) => item.normalized_url),
);

// A selected container uses its first nested anchor, while selected no-href nodes are discarded.
const containerResult = extractRadarItems(html, baseUrl, {
  selector_type: 'css',
  selector_text: '.wrapped, .without-link',
});
assert.strictEqual(containerResult.length, 1);
assert.strictEqual(containerResult[0].raw_name, 'Silver');

// URL normalization only removes explicit tracking noise and stabilizes parameter order.
assert.strictEqual(
  normalizeRadarUrl(' HTTPS://EXAMPLE.COM/product/?utm_medium=email&b=2&a=1&gclid=x#details '),
  'https://example.com/product?a=1&b=2',
);
assert.strictEqual(normalizeRadarUrl('not a URL'), '');

// Legacy item/name/link fields remain usable and now also return normalized_url.
const legacyResult = extractRadarItems(`
  <div class="item"><span class="title">Alpha Product</span><a class="link" href="/p/alpha?fbclid=1">Open</a></div>
  <div class="item"><span class="title">No Link</span></div>
`, baseUrl, {
  item_selector: '.item',
  name_selector: '.title',
  link_selector: '.link',
  attr_name: '',
});
assert.strictEqual(legacyResult.length, 2);
assert.strictEqual(legacyResult[0].normalized_url, 'https://marketplace.example/p/alpha');
assert.strictEqual(legacyResult[1].normalized_url, '');

assert.strictEqual(normalizeRadarName('  [ World   Of   Warcraft ]  '), 'world of warcraft');
assert.strictEqual(normalizeRadarName('“Hello-World!!”'), 'hello-world');

console.log('radarExtractor tests passed');

const assert = require('assert');
const { extractRadarItems, normalizeRadarName } = require('../radarExtractor');

const html = `
<div class="list">
  <div class="item">
    <a class="title" href="/game/a" title="Alpha   Game">Alpha Game</a>
  </div>
  <div class="item">
    <a class="title" href="/game/b">  Beta   Game  </a>
  </div>
  <div class="item">
    <span class="title" title="Gamma Product">Ignored Text</span>
    <a class="link" href="https://example.com/p/gamma">Open</a>
  </div>
  <div class="item">
    <a class="title" href="/game/b">Beta Game</a>
  </div>
  <div class="item">
    <a class="title" href="http://[::1">Broken Link Name</a>
  </div>
</div>
`;

const baseUrl = 'https://example.com/catalog/list';

// 1) extract multiple items + relative URL handling + dedupe + invalid href fallback.
const listResult = extractRadarItems(html, baseUrl, {
  item_selector: '.item',
  name_selector: '.title',
  link_selector: '',
  attr_name: '',
});

assert.ok(Array.isArray(listResult), 'result should be an array');
assert.strictEqual(listResult.length, 4, 'should extract 4 unique items');
assert.strictEqual(listResult[0].raw_name, 'Alpha Game');
assert.strictEqual(listResult[0].raw_url, 'https://example.com/game/a');
assert.strictEqual(listResult[1].raw_name, 'Beta Game');
assert.strictEqual(listResult[1].raw_url, 'https://example.com/game/b');
assert.strictEqual(listResult[3].raw_name, 'Broken Link Name');
assert.strictEqual(listResult[3].raw_url, '', 'invalid href should become empty string');

// 2) attr_name should override text extraction.
const attrResult = extractRadarItems(html, baseUrl, {
  item_selector: '.item',
  name_selector: '.title',
  link_selector: '.link',
  attr_name: 'title',
});
assert.strictEqual(attrResult.length, 2, 'only entries with title attr should survive');
assert.strictEqual(attrResult[0].raw_name, 'Alpha Game');
assert.strictEqual(attrResult[1].raw_name, 'Gamma Product');
assert.strictEqual(attrResult[1].raw_url, 'https://example.com/p/gamma');

// 3) normalizeRadarName behavior.
assert.strictEqual(normalizeRadarName('  [ World   Of   Warcraft ]  '), 'world of warcraft');
assert.strictEqual(normalizeRadarName('“Hello-World!!”'), 'hello-world');

console.log('radarExtractor tests passed');

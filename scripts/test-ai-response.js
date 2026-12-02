const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const OpenAI = require('openai');

process.env.AI_ENDPOINTS = JSON.stringify([
  { id: 'json', apiKey: 'fixture-key', model: 'fixture', baseURL: 'https://compatible.invalid', supportsJsonMode: true },
  { id: 'plain', apiKey: 'fixture-key', model: 'fixture', baseURL: 'https://compatible.invalid' },
  { id: 'deepseek', apiKey: 'fixture-key', model: 'fixture', baseURL: 'https://api.deepseek.com' },
  { id: 'disabled', apiKey: 'fixture-key', model: 'fixture', baseURL: 'https://api.deepseek.com', supportsJsonMode: false },
]);
const diagnostics = require('../aiResponseDiagnostics');
const { getAiEndpoints } = require('../ai');
const { requestDemandBrief } = require('../demandBrief');
const { extractSignals } = require('../signalExtractor');

function mockCompletions(t, contents) {
  const requests = [];
  t.mock.method(OpenAI.prototype, 'post', async (url, { body }) => {
    assert.equal(url, '/chat/completions');
    requests.push(body);
    assert.ok(contents.length, 'Unexpected AI request');
    return { choices: [{ message: { content: contents.shift() } }] };
  });
  return requests;
}

function tempDiagnostics(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soloinsight-ai-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  return root;
}

test('missing or null signals preserve the digest and invalid shapes fail', async (t) => {
  const root = tempDiagnostics(t);
  const save = diagnostics.saveAiResponseDiagnostic;
  const diagnostic = t.mock.method(diagnostics, 'saveAiResponseDiagnostic', (raw, endpoint) => save(raw, endpoint, root));
  const content = 'The platform raised seller fees by 2%.';
  const digest = { worth_reading: true, summary: 'Seller fees rose by 2%.', quote: content };
  mockCompletions(t, [JSON.stringify({ digest }), JSON.stringify({ signals: null, digest }),
    '{"signals":{}}', 'null', 'not JSON']);
  const extract = () => extractSignals({ content, endpoint: getAiEndpoints()[0] });
  for (let i = 0; i < 2; i++) {
    const extracted = await extract();
    assert.deepEqual(extracted.signals, []);
    assert.equal(extracted.digest.quote, content);
    assert.equal(extracted.discarded, 0);
  }
  assert.equal(diagnostic.mock.callCount(), 0);
  await assert.rejects(extract, { message: 'invalid_signal_response' });
  await assert.rejects(extract, { message: 'invalid_signal_response' });
  await assert.rejects(extract, { message: 'parse_error' });
  assert.equal(diagnostic.mock.callCount(), 3);
});

test('demand brief reads the first JSON object and requests JSON mode only on supported endpoints', async (t) => {
  const brief = { need: 'Reconcile {invoices} with "quoted" values', pain_intensity: 2, verdict: { decision: 'watch', reason: 'More evidence needed' } };
  const fenced = 'Before {unclosed aside\n```json\n' + JSON.stringify(brief) + '\n```\nAfter: {"need":"wrong"}';
  const root = tempDiagnostics(t);
  const save = diagnostics.saveAiResponseDiagnostic;
  t.mock.method(diagnostics, 'saveAiResponseDiagnostic', (raw, endpoint) => save(raw, endpoint, root));
  const requests = mockCompletions(t, [fenced, fenced, fenced, fenced, 'Broken JSON with fixture-key', '[]']);
  const endpoints = getAiEndpoints();
  const request = (endpoint) => requestDemandBrief({ title: 'fixture', evidence: [], grade: 'B', endpoint });
  for (const endpoint of endpoints) {
    const result = await request(endpoint);
    assert.equal(result.status, 'success');
    assert.equal(result.analysis.need, brief.need);
  }
  assert.deepEqual(requests.map((body) => body.response_format?.type), ['json_object', undefined, 'json_object', undefined]);
  for (const [status, expected] of [['parse_error', 'Broken JSON with [REDACTED]'], ['format_error', '[]']]) {
    const failed = await request(endpoints[0]);
    assert.equal(failed.status, status);
    assert.equal(failed.error_message, failed.diagnosticPath);
    assert.ok(failed.diagnosticPath);
    assert.equal(fs.readFileSync(path.join(root, failed.diagnosticPath), 'utf8'), expected);
  }
  assert.equal(requests.length, 6);
});

test('diagnostics redact secrets before truncation and retain only 20 generated files', (t) => {
  const root = tempDiagnostics(t);
  const raw = 'start configured-fixture-key Bearer bearer-fixture "api_key":"unknown-key" ' +
    'access_token=query-fixture https://user:pass-fixture@example.invalid/?key=url-fixture ' +
    'sk-fixture-prefix eyJfixture.segment.signature\n' + '🌱'.repeat(2400) + 'tail';
  const endpoint = { apiKey: 'configured-fixture-key', baseURL: 'https://example.invalid/?key=url-fixture' };
  const first = path.join(root, diagnostics.saveAiResponseDiagnostic(raw, endpoint, root));
  const excerpt = fs.readFileSync(first, 'utf8');
  assert.equal(Array.from(excerpt).length, 2000);
  assert.ok(excerpt.startsWith('start [REDACTED] Bearer [REDACTED]'));
  for (const secret of ['configured-fixture-key', 'bearer-fixture', 'unknown-key', 'query-fixture', 'pass-fixture',
    'url-fixture', 'sk-fixture-prefix', 'eyJfixture.segment.signature', 'tail']) {
    assert.ok(!excerpt.includes(secret), `Diagnostic contains ${secret}`);
  }
  const dir = path.dirname(first);
  fs.utimesSync(first, 0, 0);
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'unrelated');
  for (let i = 0; i < 24; i++) {
    const name = diagnostics.saveAiResponseDiagnostic('response ' + i, endpoint, root);
    assert.ok(name && fs.existsSync(path.join(root, name)));
  }
  assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith('response-')).length, 20);
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'unrelated');
});

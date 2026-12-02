const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DIAGNOSTIC_DIR = path.join('runtime-logs-delete-periodically', 'ai-response-diagnostics');
const MAX_FILES = 20;
const MAX_CHARS = 2000;
const REDACTED = '[REDACTED]';
const FILE_NAME = /^response-\d{13}-[a-f\d-]{36}\.txt$/;

function redactAiResponse(content, endpoint = {}) {
  let text = String(content ?? '');
  const secrets = [endpoint.apiKey];
  try {
    const url = new URL(endpoint.baseURL);
    secrets.push(url.password, decodeURIComponent(url.password), ...url.searchParams.values());
  } catch {
    // A URL without usable credentials does not affect the other redaction rules.
  }
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])) {
      text = text.replaceAll(form, REDACTED);
    }
  }
  return text
    .replace(/(\bhttps?:\/\/)[^\s/<>'"@]+:[^\s/<>'"@]+@/gi, `$1${REDACTED}@`)
    .replace(/\b(Bearer|Basic)([ \t]+)(?:\[REDACTED\]|"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s,;"'`<>}\]]+)/gi, `$1$2${REDACTED}`)
    .replace(/(\b(?:[\w-]*(?:api[_-]?key|token|secret)|password|authorization)["']?\s*[:=]\s*)(?:\[REDACTED\]|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|[^\s,;"'`<>&}\]]+)/gi, `$1${REDACTED}`)
    .replace(/\b(?:sk[-_][\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, REDACTED);
}

function saveAiResponseDiagnostic(content, endpoint, root = __dirname) {
  try {
    const dir = path.join(root, DIAGNOSTIC_DIR);
    const redacted = redactAiResponse(content, endpoint);
    const excerpt = Array.from(redacted).slice(0, MAX_CHARS).join('');
    fs.mkdirSync(dir, { recursive: true });
    const files = fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && FILE_NAME.test(entry.name))
      .map(({ name }) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
    for (const { name } of files.slice(0, Math.max(0, files.length - MAX_FILES + 1))) {
      fs.unlinkSync(path.join(dir, name));
    }
    const name = `response-${Date.now()}-${randomUUID()}.txt`;
    fs.writeFileSync(path.join(dir, name), excerpt, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return path.join(DIAGNOSTIC_DIR, name);
  } catch {
    // Diagnostic I/O must not replace the original error or leak response content.
    return null;
  }
}

module.exports = { saveAiResponseDiagnostic };

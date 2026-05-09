function parseRegexPattern(input, extraFlags = '') {
  const text = String(input || '');
  const literal = text.match(/^\/((?:\\.|[^/])*)\/([a-z]*)$/i);
  const source = literal ? literal[1] : text;
  const flags = new Set(`${literal ? literal[2] : ''}${extraFlags}`.split(''));
  return new RegExp(source, Array.from(flags).join(''));
}

module.exports = {
  parseRegexPattern,
};

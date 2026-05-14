function boolFromEnv(name, fallback) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function enumFromEnv(name, fallback, allowed) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return allowed.includes(value) ? value : fallback;
}

module.exports = {
  DEEPSEEK_API_KEY: 'sk-a395b9edbd5245909039a2e6fa08e514',
  DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
  DEEPSEEK_CHAT_MODEL: process.env.DEEPSEEK_CHAT_MODEL || 'deepseek-v4-flash',
  DEEPSEEK_THINKING_TYPE: enumFromEnv('DEEPSEEK_THINKING_TYPE', 'disabled', ['enabled', 'disabled']),
  SIMILARITY_THRESHOLD: numberFromEnv('SIMILARITY_THRESHOLD', 0.85),
  DB_PATH: process.env.DB_PATH || './data/opportunity.db',
  CHROME_DEBUG_URL: process.env.CHROME_DEBUG_URL || 'http://localhost:9222',
  PLAYWRIGHT_HEADLESS: boolFromEnv('PLAYWRIGHT_HEADLESS', false),
  CRAWL_DELAY_MIN: numberFromEnv('CRAWL_DELAY_MIN', 2000),
  CRAWL_DELAY_MAX: numberFromEnv('CRAWL_DELAY_MAX', 5000),
  MAX_CONTENT_CHARS: numberFromEnv('MAX_CONTENT_CHARS', 3500), //感觉3500更符合每个页面的最长内容
  PORT: numberFromEnv('PORT', 4000),
};

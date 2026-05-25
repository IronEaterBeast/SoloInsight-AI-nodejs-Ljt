function boolFromEnv(name, fallback) {
  // name: 环境变量名；fallback: 未配置时的默认布尔值。
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function numberFromEnv(name, fallback) {
  // 将环境变量解析为数字；无法解析时回退默认值。
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function enumFromEnv(name, fallback, allowed) {
  // 只允许白名单枚举值，避免拼写错误把配置带坏。
  const value = process.env[name];
  if (value === undefined) return fallback;
  return allowed.includes(value) ? value : fallback;
}

/*
 * 日常使用时，只需要修改这个数组。
 *
 * 每一项表示一个可以被随机选中的 AI 接口。需要多个模型或不同 thinking
 * 配置时，复制对象并修改其中字段即可。apiKey 为空的项不会参与调用。
 *
 * 第一项中的 DEEPSEEK_* 环境变量只用于兼容旧的启动方式：
 * - 直接修改 config.js：把 apiKey 的 '' 改为真实 key；
 * - 继续用环境变量：无需修改代码，设置 DEEPSEEK_API_KEY 即可。
 */
const configuredAiEndpoints = [
  {
    provider: 'deepseek',
    apiKey: process.env.DEEPSEEK_API_KEY || 'sk-ec28ee3caba446d1a4198ff2bf1912d9', // 直接配置时，在 '' 中填写 DeepSeek key。
    baseURL: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
    model: process.env.DEEPSEEK_CHAT_MODEL || 'deepseek-v4-flash',
    thinkingType: enumFromEnv('DEEPSEEK_THINKING_TYPE', 'disabled', ['enabled', 'disabled']),
    supportsThinking: true,
  },
  // 新增接口示例（取消注释并填写 key 后才会使用）：
  // {
  //   provider: 'openai',
  //   apiKey: '',
  //   baseURL: 'https://api.openai.com/v1',
  //   model: 'gpt-5.4',
  //   thinkingType: 'disabled',
  //   supportsThinking: false,
  // },
];

module.exports = {
  // 程序实际读取的唯一 AI 配置池。系统环境变量 AI_ENDPOINTS 可整体覆盖上方数组。
  AI_ENDPOINTS: (() => {
    // Windows 下若使用环境变量覆盖，建议使用单行 JSON，避免转义问题。
    const raw = process.env.AI_ENDPOINTS;
    if (raw === undefined || String(raw).trim() === '') return configuredAiEndpoints;
    try {
      const override = JSON.parse(raw);
      if (!Array.isArray(override)) {
        console.warn('[配置] AI_ENDPOINTS 解析成功但不是 JSON 数组；已回退使用 configuredAiEndpoints');
        return configuredAiEndpoints;
      }
      return override;
    } catch (err) {
      console.warn(`[配置] AI_ENDPOINTS 解析失败：${err.message}；已回退使用 configuredAiEndpoints`);
      return configuredAiEndpoints;
    }
  })(),
  // 向量相似度阈值（机会合并去重）。
  SIMILARITY_THRESHOLD: numberFromEnv('SIMILARITY_THRESHOLD', 0.85),
  // SQLite 数据库路径。
  DB_PATH: process.env.DB_PATH || './data/opportunity.db',
  // 本机 Chrome 远程调试地址（CDP）。
  CHROME_DEBUG_URL: process.env.CHROME_DEBUG_URL || 'http://localhost:9222',
  // Playwright 是否无头运行（当前项目默认 false）。
  PLAYWRIGHT_HEADLESS: boolFromEnv('PLAYWRIGHT_HEADLESS', false),
  // 采集随机延迟最小毫秒。
  CRAWL_DELAY_MIN: numberFromEnv('CRAWL_DELAY_MIN', 2000),
  // 采集随机延迟最大毫秒。
  CRAWL_DELAY_MAX: numberFromEnv('CRAWL_DELAY_MAX', 5000),
  // 送入 AI 前的正文最大长度（字符）。
  MAX_CONTENT_CHARS: numberFromEnv('MAX_CONTENT_CHARS', 3500), //感觉3500更符合每个页面的最长内容
  // Web 服务监听端口。
  PORT: numberFromEnv('PORT', 4000),
};

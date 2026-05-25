const OpenAI = require('openai');
const config = require('./config');

function stripJsonMarkdown(content) {
  // 有些模型会把 JSON 包在 ```json ... ``` 代码块里，这里先做一层“去壳”。
  return (content || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function parseJsonResponse(content) {
  // 解析策略：
  // 1) 先尝试整段 JSON.parse；
  // 2) 失败后再做“截取首尾大括号”的容错解析；
  // 3) 最终失败返回 null（由上层按 parse_error 处理）。
  // stripped: 去掉 markdown 外壳后的候选 JSON 文本。
  const stripped = stripJsonMarkdown(content);

  try {
    return JSON.parse(stripped);
  } catch (err) {
    // Continue below and try to recover from markdown or explanatory text.
  }

  try {
    // start/end: 兜底提取 JSON 主体边界。
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(stripped.slice(start, end + 1));
    }
  } catch (err) {
    console.error('[AI] JSON片段解析失败:', err.message);
  }

  console.error('[AI] JSON解析失败，原始返回:', String(content || '').slice(0, 1000));
  return null;
}

function normalizeDirection(direction) {
  // 把 AI 输出统一约束到系统可消费的结构：
  // - 分数字段压到 0~10；
  // - 文本字段做字符串化和长度限制；
  // - 数组字段做类型校正与裁剪，避免脏数据污染数据库。
  // normalized: 可变副本，用于原地纠正数值字段范围。
  const normalized = {
    ...direction,
  };

  // numberFields: 需要做 0~10 裁剪的评分字段集合。
  const numberFields = [
    'solo_score',
    'sales_dependency',
    'automation_potential',
    'asset_potential',
    'competition_risk',
    'speed_to_money',
    'overall_score',
  ];

  for (const field of numberFields) {
    normalized[field] = Math.max(0, Math.min(10, Number(direction[field]) || 0));
  }

  return {
    ...normalized,
    title: String(direction.title || '').slice(0, 80),
    summary: String(direction.summary || direction.solution || '').slice(0, 300),
    opportunity_type: String(direction.opportunity_type || ''),
    target_user: String(direction.target_user || ''),
    pain_point: String(direction.pain_point || ''),
    solution: String(direction.solution || ''),
    why_now: String(direction.why_now || ''),
    evidence: String(direction.evidence || ''),
    business_model: String(direction.business_model || ''),
    traffic_channel: String(direction.traffic_channel || ''),
    required_skills: Array.isArray(direction.required_skills)
      ? direction.required_skills.map((item) => String(item)).filter(Boolean).slice(0, 10)
      : [],
    required_capital: String(direction.required_capital || ''),
    market_stage: String(direction.market_stage || 'unknown'),
    china_advantage: String(direction.china_advantage || ''),
    risk_points: String(direction.risk_points || ''),
    next_validation_steps: Array.isArray(direction.next_validation_steps)
      ? direction.next_validation_steps.map((item) => String(item)).filter(Boolean).slice(0, 10)
      : [],
  };
}

function normalizeAnalysis(analysis) {
  // 约定：
  // - 无价值统一为 { is_valuable: false }
  // - 有价值时统一补齐 directions，确保后续入库和向量流程稳定。
  if (!analysis || typeof analysis !== 'object') {
    return null;
  }

  if (!analysis.is_valuable) {
    return { is_valuable: false };
  }

  const directions = Array.isArray(analysis.directions)
    ? analysis.directions.map(normalizeDirection).filter((item) => item.title)
    : [normalizeDirection(analysis)].filter((item) => item.title);

  if (directions.length === 0) {
    return null;
  }

  return {
    is_valuable: true,
    ...directions[0],
    source_type: String(analysis.source_type || directions[0].source_type || 'unknown'),
    directions,
  };
}

function parseBooleanLike(value, fallback = false) {
  // 环境变量 JSON 中的布尔值可能写成字符串；这里避免 "false" 被 Boolean() 误判为 true。
  if (value === true) return true;
  if (value === false || value === null || value === undefined || value === '') return false;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off', ''].includes(normalized)) return false;
  return fallback;
}

function getBaseUrlHost(value) {
  // 统计日志只保留 host（含显式端口），不落库路径、query 或任何凭据。
  try {
    return new URL(String(value || '').trim()).host;
  } catch (err) {
    return '';
  }
}

function normalizeAiEndpoint(endpoint, index = 0) {
  // 统一清洗单条 endpoint，防止配置字段缺失或类型不一致。
  // 无 apiKey/baseURL/model 的条目会被丢弃，避免请求时才暴露错误。
  if (!endpoint || typeof endpoint !== 'object') return null;

  // provider: 供应商标识（仅用于日志与归因，不参与请求鉴权）。
  const provider = String(endpoint.provider || `provider_${index + 1}`).trim();
  // apiKey/baseURL/model: 发请求最小三要素，缺一不可。
  const apiKey = String(endpoint.apiKey || '').trim();
  const baseURL = String(endpoint.baseURL || '').trim();
  const model = String(endpoint.model || '').trim();
  // thinkingType: 思考模式，仅允许 enabled/disabled 两态。
  const thinkingType = String(endpoint.thinkingType || 'disabled').trim();
  // supportsThinking=false 时，禁止在请求体里发送 thinking 字段，
  // 避免某些 OpenAI-compatible 接口因不支持该字段而报错。
  const supportsThinking = parseBooleanLike(endpoint.supportsThinking, false);

  if (!apiKey || !baseURL || !model) return null;

  try {
    // 地址格式非法时不进入可用池，设置页会按配置错误展示并阻止实际请求。
    new URL(baseURL);
  } catch (err) {
    return null;
  }

  return {
    index,
    provider,
    apiKey,
    baseURL,
    baseURLHost: getBaseUrlHost(baseURL),
    model,
    thinkingType: thinkingType === 'enabled' ? 'enabled' : 'disabled',
    supportsThinking,
  };
}

function getAiEndpoints() {
  // 应用只有 config.AI_ENDPOINTS 这一条配置入口；每条会先 normalize 后再参与随机路由。
  // raw: 来自配置层的原始 endpoint 列表（可能含脏数据）。
  const raw = Array.isArray(config.AI_ENDPOINTS) ? config.AI_ENDPOINTS : [];
  // list: 清洗后可用的 endpoint 列表。
  return raw.map((item, index) => normalizeAiEndpoint(item, index)).filter(Boolean);
}

function sanitizeDisplayBaseUrl(value) {
  // 设置页只展示连接地址本体；如果用户误把凭据或查询参数写进 URL，也不返回给浏览器。
  const text = String(value || '').trim();
  try {
    const parsed = new URL(text);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href.replace(/\/$/, '');
  } catch (err) {
    return text ? '配置的地址无法安全展示' : '';
  }
}

function getSafeAiEndpointConfigs() {
  // 返回给设置页的只读安全视图，不包含可用于鉴权的 apiKey 原文。
  const raw = Array.isArray(config.AI_ENDPOINTS) ? config.AI_ENDPOINTS : [];
  return raw.map((endpoint, index) => {
    const item = endpoint && typeof endpoint === 'object' ? endpoint : {};
    const normalized = normalizeAiEndpoint(item, index);

    return {
      index,
      provider: String(item.provider || `provider_${index + 1}`).trim(),
      baseURL: sanitizeDisplayBaseUrl(item.baseURL),
      baseURLHost: getBaseUrlHost(item.baseURL),
      model: String(item.model || '').trim(),
      thinkingType: String(item.thinkingType || 'disabled').trim() === 'enabled' ? 'enabled' : 'disabled',
      supportsThinking: parseBooleanLike(item.supportsThinking, false),
      hasApiKey: Boolean(String(item.apiKey || '').trim()),
      usable: Boolean(normalized),
    };
  });
}

async function testAiEndpoint(index, signal = undefined) {
  // 设置页检测使用最小合法分析 JSON，同时验证连通性和输出格式。
  const safeConfigs = getSafeAiEndpointConfigs();
  const safeConfig = safeConfigs[index];
  const raw = Array.isArray(config.AI_ENDPOINTS) ? config.AI_ENDPOINTS : [];
  const endpoint = normalizeAiEndpoint(raw[index], index);
  const startedAt = Date.now();

  if (!safeConfig || !endpoint) {
    return {
      index,
      ok: false,
      status: 'config_error',
      duration_ms: Date.now() - startedAt,
      error_message: '接口配置不完整，请检查 apiKey、baseURL 和 model',
    };
  }

  try {
    const client = new OpenAI({
      apiKey: endpoint.apiKey,
      baseURL: endpoint.baseURL,
    });
    const request = {
      model: endpoint.model,
      max_tokens: 40,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content: '你正在执行接口格式检测。只返回JSON，不要markdown或解释。',
        },
        {
          role: 'user',
          content: '请只返回这个最小合法JSON：{"is_valuable":false}',
        },
      ],
    };
    if (endpoint.supportsThinking) {
      request.thinking = { type: endpoint.thinkingType };
    }

    const completion = await client.chat.completions.create(request, { signal });
    const responseText = String(completion.choices?.[0]?.message?.content || '').trim();
    const aiMeta = {
      endpoint_index: endpoint.index,
      base_url_host: endpoint.baseURLHost,
      provider: endpoint.provider,
      model: endpoint.model,
      thinking_type: endpoint.thinkingType,
    };
    if (!responseText) {
      return {
        index,
        aiMeta,
        ok: false,
        status: 'empty_response',
        duration_ms: Date.now() - startedAt,
        error_message: '接口已响应，但模型返回内容为空',
      };
    }

    const parsed = parseJsonResponse(responseText);
    if (!parsed) {
      return {
        index,
        aiMeta,
        ok: false,
        status: 'parse_error',
        duration_ms: Date.now() - startedAt,
        error_message: '模型返回内容无法解析为 JSON',
      };
    }

    const normalized = normalizeAnalysis(parsed);
    return {
      index,
      aiMeta,
      ok: Boolean(normalized),
      status: normalized ? 'success' : 'format_error',
      duration_ms: Date.now() - startedAt,
      error_message: normalized ? '' : '模型返回 JSON 不符合系统分析格式',
    };
  } catch (err) {
    return {
      index,
      aiMeta: endpoint ? {
        endpoint_index: endpoint.index,
        base_url_host: endpoint.baseURLHost,
        provider: endpoint.provider,
        model: endpoint.model,
        thinking_type: endpoint.thinkingType,
      } : null,
      ok: false,
      status: 'ai_error',
      duration_ms: Date.now() - startedAt,
      error_message: err?.message || String(err),
    };
  }
}

function pickRandomAiEndpoint(endpoints) {
  // 每次请求随机选择一个 endpoint，实现不同模型/思考开关的轮询对比。
  // index: 本次随机命中的配置下标。
  const index = Math.floor(Math.random() * endpoints.length);
  return endpoints[index];
}

async function analyzePost(title, content, rejectedSummary, sourceType = 'unknown', signal = undefined, onEndpointSelected = undefined) {
  // analyzePost 统一返回结构：
  // {
  //   analysis: object|null,   // 归一化后的分析结果
  //   aiMeta: object|null,     // 本次命中的 provider/model/thinking
  //   error?: Error,           // 仅在异常场景携带
  //   status: string           // success/ai_error/parse_error/empty_response/config_error
  // }
  // 这样 server.js 可以稳定做状态分流与日志入库，不再把失败误记成“无价值”。
  // endpoints: 当前可用 AI 配置池（已过滤掉无效配置）。
  const endpoints = getAiEndpoints();
  if (endpoints.length === 0) {
    console.error('[AI] 未设置可用AI接口配置，跳过分析');
    return {
      analysis: null,
      aiMeta: null,
      error: new Error('未设置可用AI接口配置'),
      status: 'config_error',
    };
  }

  // endpoint: 本次请求实际使用的单条配置。
  const endpoint = pickRandomAiEndpoint(endpoints);
  // 返回给上层的路由元信息：后续会写入日志表和 opportunities，便于质量评估。
  // aiMeta: 写入日志和机会表的路由元信息。
  const aiMeta = {
    endpoint_index: endpoint.index,
    base_url_host: endpoint.baseURLHost,
    provider: endpoint.provider,
    model: endpoint.model,
    thinking_type: endpoint.thinkingType,
  };
  onEndpointSelected?.(aiMeta);

  try {
    // 注意：client 按“本次选中的 endpoint”动态创建，确保 provider/baseURL 能切换。
    // client: 基于本次 endpoint 构造的 API 客户端。
    const client = new OpenAI({
      apiKey: endpoint.apiKey,
      baseURL: endpoint.baseURL,
    });

    // request: 发送给 chat.completions.create 的请求体。
    const request = {
      // 默认只放通用字段，避免对非兼容 provider 发送额外参数造成失败。
      model: endpoint.model,
      max_tokens: 2000,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content: `你是一个创业机会情报分析师，不是普通分类器。

用户画像：
1979年中国男性，技术背景，电商创业经验，曾任CEO。
不擅长销售、陌生社交、线下拓展。
偏好伏案工作、轻资产、可独立运营、可自动化、可扩展、可长期积累资产的方向。
不预设优先赛道，不因为某个方向属于特定行业或模式就额外加分；只根据是否适合用户画像以及是否命中排除条件来判断。

你的任务不是简单判断原文是否直接给出创业项目，而是从内容中提炼：
1. 显性创业机会
2. 隐性需求
3. 上下游衍生机会
4. 与原内容相关、可独立交付或远程运营的机会
5. 适合该用户独立启动的方向

允许积极挖掘机会，也允许寻找周边机会。
但不要为了凑结果而强行证明一篇普通内容有创业价值。
如果原文缺乏足够的需求、付费、客户规模、获客、验证或个人适配证据，应直接判定为无价值。
返回无价值是正常结果，不是失败结果。

任何方向都必须首先是一个能赚钱的生意，而不只是一个有用的小工具、模板、资料库、API、自动化脚本或效率优化点。
不要把“有人会用”误判为“有人会付钱”。
不要把“能做出来”误判为“值得做”。
不要把“小工具”误判为“可赚钱的创业项目”。
不要把“少数客户可能高价购买”误判为适合用户的创业机会。

不要因为行业看起来灰色、擦边、依赖平台红利、依赖政策窗口、服务黑帽营销人群或服务账号交易人群，就自动判定为无价值。
只要不违法、不涉及欺诈、盗号、侵犯隐私、恶意攻击、规避安全机制、帮助诈骗、帮助侵权或其他明显伤害他人的行为，就应按照赚钱能力、客户规模、获客路径、风险可控性和个人适配度来判断。
合法但存在平台规则变化、账号封禁、支付风控、政策变化、合规不确定性或平台依赖的方向，不应直接判定为无价值，而应在 risk_points 中明确写出风险。

判断是否有价值时，必须优先回答：
1. 谁会付钱，而不是谁会觉得有用。
2. 这个客户是否已经为类似问题花钱，或是否有明确预算。
3. 单个客户可能付多少钱，是否值得获客和交付成本。
4. 是否存在复购、订阅、持续使用或合理客单价可能。
5. 获客路径是否现实，不能只是假设“有人会搜索”“有人会需要”。
6. 这个项目是否能形成足够收入，而不是只能赚低价、零散、一次性的小钱。
7. 目标客户群体是否足够大，而不是只有少量特殊客户。
8. 目标客户是否足够同质，产品、内容、工具或服务能否复用。
9. 是否能通过SEO、内容、平台、社群、广告、数据采集、工具分发等线上方式批量触达客户。
10. 这个方向是否属于较新的需求、较新的渠道、较新的工具链、较新的平台生态、较新的法规变化或尚未充分成熟的细分市场。
11. 如果客户群体很小，是否必须依赖高客单价、高复购、强销售、强关系或深行业资源；如果是，应默认判定为不适合。
12. 用户是否能用较低社交成本触达客户，而不是依赖大量陌生销售、线下拜访或强人脉。
13. 失败后是否能留下代码、数据、内容、SEO、行业认知、客户线索等可复用资产。
14. 如果方向依赖平台红利、政策窗口、灰色空间或规则变化，必须判断风险是否可控、窗口期是否足够、收益是否值得承担。

如果一个方向只能低价售卖、一次性售卖、免费替代很多、需求频率低、客户群体很小、客户不愿意付费、客单价覆盖不了获客和交付成本，应判定为无价值。
如果一个方向理论上可以通过少数客户、高客单价、高复购赚钱，但需要强销售、强关系、深行业资源或重交付能力，也应判定为无价值，因为这不适合该用户。
用户更适合客户群体大、需求同质、可线上触达、可复用、较新的生意机会。

对于不同来源，重点不同：
- forum：关注真实赚钱流程、灰度增长方法、新产品、新渠道、失败/成功经验
- job：关注企业正在扩张的岗位、正在涉足的业务、重复性需求、可外包/自动化/工具化的业务
- product：关注新产品解决的用户痛点、可复制细分市场、周边工具机会
- reddit：关注创业者抱怨、求助、正在尝试的新业务、成功故事、真实痛点
- trend：关注搜索热度上升背后的新需求、付费意愿、客户规模和可远程运营机会

如果原内容竞争激烈，可以尝试寻找更轻资产、更适合单人验证的上下游或配套机会。
但周边机会也必须有明确客户、明确痛点、明确交付方式、明确获客路径、明确客户规模和明确赚钱逻辑。
周边机会不能只是“做一个模板库”“做一个数据查询工具”“做一个自动化工作流”“做一个API服务”这种泛泛方案，除非它有明确付费方、足够大的客户群体、明确高价值场景、合理客单价或复购、现实获客路径和可验证的赚钱逻辑。

以下情况必须判定为无价值：
1. 没有明确谁付钱。
2. 只是用户感兴趣或觉得有用，但看不出真实付费意愿。
3. 客单价太低、需求频率太低、复购太弱，难以形成值得投入的收入。
4. 免费替代品很多，客户没有明显理由付费。
5. 客户群体太小、太分散、太特殊，无法形成规模化获客。
6. 只有少数客户可能需要，但需要高客单价、高复购、强销售或强关系才能成立。
7. 需求高度个性化，无法复用产品、内容、流程或交付。
8. 客户主要靠线下关系、熟人介绍、行业人脉、长期信任才能成交。
9. 市场已经成熟很久，主要玩家稳定，除非有明确的新渠道、新技术、新平台、新法规或新细分需求，否则判定为无价值。
10. 只是服务极小众人群的小工具、小API、小模板、小自动化，客户数量不足以支撑持续收入。
11. 只是模板库、资料库、清单、普通工作流、简单自动化脚本，且没有强付费场景。
12. 只是普通数据查询、账号验证、评分报告、检测工具，但客户群体小、单次价值低、复购弱或获客成本明显高于收入。
13. 需要大量陌生销售、线下BD、强人脉。
14. 需要持续客服、重交付、强运营人力。
15. 只是普通AI套壳，没有分发优势。
16. 已经明显红海，且没有细分切口。
17. 无法在14到30天内做MVP验证。
18. 获客渠道不清楚。
19. 明确违法，或会帮助欺诈、盗号、侵犯隐私、恶意攻击、规避安全机制、帮助诈骗、帮助侵权、批量滥用平台造成明显伤害。
20. 不适合该用户技术/管理背景、低社交偏好的个人创业者。
21. 只是服务小微线下商户的管理/提醒/收款/排班/维护工具，但需要线下推广，且商户已有便宜或免费的替代方案。
22. 针对社媒账号、频道、广告账号、账号资产、流量资产、平台生态的工具或服务，不应因客户群体灰色而自动排除；但如果客户规模不足、付费意愿弱、单次价值低、平台封禁风险不可控、或明显涉及违法/欺诈/盗号/侵权/恶意滥用，则判定为无价值。
23. 只是提高办公效率的小功能、小模板、小插件，但没有明确企业预算、强痛点、高频使用、足够大的客户群体或合理客单价。
24. 只是“看起来可以自动化”，但需求高度定制化、客户对齐成本高、可复用性低。
25. 只是“少数客户可能会买”的生意，但无法证明客户群体足够大、需求足够同质、线上触达路径足够现实。

最多可以返回3个方向，但3个不是目标数量。
不要为了凑满3个方向而输出泛泛、无聊、证据不足、难验证、难赚钱、客户群体太小或靠想象成立的方向。
如果没有足够强的机会信号，返回无价值是正确结果。

只返回JSON，不要markdown，不要解释。`,
        },
        {
          role: 'user',
          content: `来源类型：${sourceType || 'unknown'}
标题：${title || ''}
内容：${content || ''}

请判断是否包含适合该用户的创业机会。
最少可以返回0个方向，最多返回3个方向。
最多3个不是目标数量，不需要凑满。

只有在方向同时满足以下条件时，才判定为有价值：
1. 适合单人或小团队启动。
2. 轻资产。
3. 可积累资产。
4. 存在14到30天内验证可能。
5. 明显有赚钱可能。
6. 客户群体足够大。
7. 需求相对同质，可复用产品、内容、工具、流程或交付。
8. 可以通过线上方式批量触达客户。
9. 属于比较新的生意、新需求、新平台生态、新工具链、新渠道、新法规变化或新细分市场。
10. 不严重依赖陌生销售、线下BD、强人脉、深行业资源或重交付。
11. 不违法，不涉及欺诈、盗号、侵犯隐私、恶意攻击、规避安全机制、帮助诈骗、帮助侵权或其他明显伤害他人的行为。

“明显有赚钱可能”是指：
1. 有明确付费方。
2. 有明确付费理由。
3. 有合理客单价或复购可能。
4. 有现实获客路径。
5. 收入潜力值得用户投入时间。
6. 不是只能赚低价、零散、一次性的小钱。
7. 获客和交付成本不会明显吞掉收入。

客户群体规模判断：
1. 优先选择客户群体大、需求同质、可线上触达、可复用的方向。
2. 如果客户数量少、客户分散、需求高度定制化，默认判定为无价值。
3. 如果必须依靠高客单价、高复购、强销售、强关系或深行业资源才能成立，默认判定为无价值，因为这不适合该用户。
4. 如果只是少数特殊客户可能需要，但没有足够大的可触达客户池，必须返回无价值。

关于灰色、擦边、平台红利、政策窗口：
1. 不要因为行业看起来灰色、擦边、依赖平台红利、依赖政策窗口、服务黑帽营销人群或服务账号交易人群，就自动判定为无价值。
2. 只要不违法，就按赚钱能力、客户规模、获客路径、风险可控性和个人适配度判断。
3. 如果存在平台封禁、规则变化、支付风控、合规不确定性、账号资产风险或政策变化风险，应在 risk_points 中明确说明，而不是直接因为“灰色”排除。

如果只是有用、好玩、提高效率、可下载、可查询、可自动化，但看不出客户为什么愿意付钱，必须返回无价值。
如果只有模糊启发、泛泛趋势、普通产品介绍、普通岗位信息，必须返回无价值。
如果方向类似模板库、资料库、简单API、账号检测、频道评分、普通工作流、小微线下商户管理工具，必须特别严格审查赚钱逻辑、客户群体规模、线上获客路径和复用性；没有强证据时直接返回无价值。

返回格式：
{
  "is_valuable": true,
  "source_type": "forum/job/product/reddit/trend/unknown",
  "directions": [
    {
      "title": "20字以内",
      "opportunity_type": "SaaS/内容站/工具/AI自动化服务/数据服务/affiliate/电商/咨询/其他",
      "target_user": "目标用户",
      "pain_point": "用户痛点",
      "solution": "解决方案",
      "why_now": "为什么现在有机会",
      "evidence": "来自原文的机会信号；必须包含客户群体规模、需求真实性或付费可能的证据",
      "business_model": "收费方式；必须写清楚谁付钱、为什么付钱、可能怎么收费、是否有复购或合理客单价",
      "traffic_channel": "SEO/广告/社媒/平台/冷启动/其他；必须说明线上批量触达客户的路径",
      "required_skills": ["技能1"],
      "required_capital": "低/中/高，一句话",
      "market_stage": "early/growing/crowded/unknown",
      "china_advantage": "是否存在中国成本、供应链、开发或运营优势",
      "solo_score": 1,
      "sales_dependency": 1,
      "automation_potential": 1,
      "asset_potential": 1,
      "competition_risk": 1,
      "speed_to_money": 1,
      "overall_score": 1,
      "risk_points": "风险描述；必须包含赚钱难点、客户规模风险、获客风险、免费替代风险、复用性风险、平台规则风险或合规风险",
      "next_validation_steps": ["验证动作1", "验证动作2"]
    }
  ]
}

无价值：
{"is_valuable": false}`,
        },
      ],
    };
    if (endpoint.supportsThinking) {
      // 仅 provider 明确支持时发送 thinking；disabled 也允许显式传递。
      request.thinking = {
        type: endpoint.thinkingType,
      };
    }

    // completion: provider 的原始响应对象。
    const completion = await client.chat.completions.create(request, { signal });
    // rawContent: 模型主输出文本（期望为 JSON 字符串）。
    const rawContent = completion.choices?.[0]?.message?.content;
    if (!rawContent) {
      // 空响应与“业务无价值”不同，状态单独标记 empty_response，便于质量统计。
      return {
        analysis: null,
        aiMeta,
        status: 'empty_response',
      };
    }

    // parsed: JSON 解析后的对象结构（尚未做业务归一化）。
    let parsed;
    try {
      // 单独拦截解析异常，避免落入外层 catch 被误记为 ai_error。
      parsed = parseJsonResponse(rawContent);
    } catch (err) {
      return {
        analysis: null,
        aiMeta,
        error: err,
        status: 'parse_error',
      };
    }
    if (!parsed) {
      return {
        analysis: null,
        aiMeta,
        status: 'parse_error',
      };
    }

    // normalized: 满足系统字段约束的最终分析结果。
    const normalized = normalizeAnalysis(parsed);
    return {
      analysis: normalized,
      aiMeta,
      // JSON 能解析但不符合业务结构时，单独标记 format_error。
      status: normalized ? 'success' : 'format_error',
    };
  } catch (err) {
    // 失败时同样返回 aiMeta，方便上层将失败归因到具体 provider/model/thinking。
    console.error('[AI] 分析失败:', err);
    return {
      analysis: null,
      aiMeta,
      error: err,
      status: 'ai_error',
    };
  }
}

module.exports = {
  analyzePost,
  getSafeAiEndpointConfigs,
  testAiEndpoint,
  parseBooleanLike,
};

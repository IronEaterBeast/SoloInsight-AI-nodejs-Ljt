const OpenAI = require('openai');
const config = require('./config');

const client = new OpenAI({
  apiKey: config.DEEPSEEK_API_KEY,
  baseURL: config.DEEPSEEK_BASE_URL,
});

function stripJsonMarkdown(content) {
  return (content || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function parseJsonResponse(content) {
  const stripped = stripJsonMarkdown(content);

  try {
    return JSON.parse(stripped);
  } catch (err) {
    // Continue below and try to recover from markdown or explanatory text.
  }

  try {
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
  const normalized = {
    ...direction,
  };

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

async function analyzePost(title, content, rejectedSummary, sourceType = 'unknown') {
  if (!config.DEEPSEEK_API_KEY) {
    console.error('[AI] 未设置 DEEPSEEK_API_KEY，跳过分析');
    return null;
  }

  try {
    const request = {
      model: config.DEEPSEEK_CHAT_MODEL,
      max_tokens: 2000,
      temperature: 0,
      thinking: {
        type: config.DEEPSEEK_THINKING_TYPE,
      },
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

对于不同来源，重点不同：
- forum：关注真实赚钱流程、灰度增长方法、新产品、新渠道、失败/成功经验
- job：关注企业正在扩张的岗位、正在涉足的业务、重复性需求、可外包/自动化/工具化的业务
- product：关注新产品解决的用户痛点、可复制细分市场、周边工具机会
- reddit：关注创业者抱怨、求助、正在尝试的新业务、成功故事、真实痛点
- trend：关注搜索热度上升背后的新需求、付费意愿和可远程运营机会

如果原内容竞争激烈，要尝试寻找更轻资产、更适合单人验证的上下游或配套机会。

已判断不适合的方向如下，若高度相似请判定无价值：
${rejectedSummary || ''}

只返回JSON，不要markdown，不要解释。`,
        },
        {
          role: 'user',
          content: `来源类型：${sourceType || 'unknown'}
标题：${title || ''}
内容：${content || ''}

请判断是否包含适合该用户的创业机会。
最少可以返回0个方向，最多返回3个方向。
只有在方向适合单人或小团队、轻资产、可积累资产时，才判定为有价值。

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
      "evidence": "来自原文的机会信号",
      "business_model": "收费方式",
      "traffic_channel": "SEO/广告/社媒/平台/冷启动/其他",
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
      "risk_points": "风险描述",
      "next_validation_steps": ["验证动作1", "验证动作2"]
    }
  ]
}

无价值：
{"is_valuable": false}`,
        },
      ],
    };

    const completion = await client.chat.completions.create(request);

    const rawContent = completion.choices?.[0]?.message?.content;
    if (!rawContent) {
      return null;
    }

    return normalizeAnalysis(parseJsonResponse(rawContent));
  } catch (err) {
    console.error('[AI] 分析失败:', err);
    return null;
  }
}

module.exports = {
  analyzePost,
};

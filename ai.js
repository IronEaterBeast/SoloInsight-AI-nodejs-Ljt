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
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(stripped.slice(start, end + 1));
    }
    throw err;
  }
}

function normalizeAnalysis(analysis) {
  if (!analysis || typeof analysis !== 'object') {
    return null;
  }

  if (!analysis.is_valuable) {
    return { is_valuable: false };
  }

  return {
    is_valuable: true,
    title: String(analysis.title || '').slice(0, 80),
    summary: String(analysis.summary || '').slice(0, 300),
    required_skills: Array.isArray(analysis.required_skills)
      ? analysis.required_skills.map((item) => String(item)).filter(Boolean).slice(0, 10)
      : [],
    required_capital: String(analysis.required_capital || ''),
    solo_score: Math.max(0, Math.min(10, Number(analysis.solo_score) || 0)),
    risk_points: String(analysis.risk_points || ''),
  };
}

async function analyzePost(title, content, rejectedSummary) {
  if (!config.DEEPSEEK_API_KEY) {
    console.error('[AI] 未设置 DEEPSEEK_API_KEY，跳过分析');
    return null;
  }

  try {
    const completion = await client.chat.completions.create({
      model: config.DEEPSEEK_CHAT_MODEL,
      max_tokens: 1000,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content: `你是一个创业机会分析师。
用户画像：1979年出生中国男性，技术背景，电商创业经验，曾任CEO，
不擅长销售和线下社交，偏好伏案工作，精力有限，
目标是建立能持续赚钱的企业，偏好轻资产、可独立运营的方向。
只返回JSON，不要有任何其他文字、解释或markdown代码块符号。
以下是用户已判断为不适合的方向，若新内容与之高度相似请直接判定为无价值：
${rejectedSummary || ''}`,
        },
        {
          role: 'user',
          content: `标题：${title || ''}
内容：${content || ''}
请判断是否包含适合该用户的创业机会，只返回如下JSON之一：
有价值：
{
  "is_valuable": true,
  "title": "20字以内",
  "summary": "100字以内",
  "required_skills": ["技能1"],
  "required_capital": "低/中/高，一句话",
  "solo_score": 8,
  "risk_points": "风险描述"
}
无价值：{"is_valuable": false}`,
        },
      ],
    });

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

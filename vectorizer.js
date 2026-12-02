const fs = require('fs');
const path = require('path');

let pipeline = null;
let loadingModel = null;

function isModelLoaded() {
  return Boolean(pipeline);
}

async function loadModel() {
  if (pipeline) return pipeline;
  if (loadingModel) return loadingModel;

  loadingModel = initializeModel();
  try {
    return await loadingModel;
  } finally {
    loadingModel = null;
  }
}

async function initializeModel() {
  const modelCacheDir = path.join(__dirname, 'data', 'models');
  fs.mkdirSync(modelCacheDir, { recursive: true });

  const transformers = await import('@xenova/transformers');
  transformers.env.cacheDir = modelCacheDir;

  pipeline = await transformers.pipeline(
    'feature-extraction',
    'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
  );

  console.log('[向量] 模型加载完成');
  return pipeline;
}

async function encode(text) {
  const extractor = await loadModel();
  const output = await extractor(text, {
    pooling: 'mean',
    normalize: true,
  });

  return Array.from(output.data);
}

function buildOpportunityVectorText(opportunity) {
  return [
    opportunity.title,
    opportunity.summary,
    opportunity.opportunity_type,
    opportunity.target_user,
    opportunity.pain_point,
    opportunity.solution,
    opportunity.why_now,
    opportunity.business_model,
    opportunity.manual_notes ? String(opportunity.manual_notes).slice(0, 3000) : '',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
}

function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length !== vecB.length) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i += 1) {
    dot += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function findSimilarDirection(newVector, allVectors, threshold) {
  if (!Array.isArray(allVectors) || allVectors.length === 0) {
    return null;
  }

  let bestDirectionId = null;
  let bestScore = -Infinity;

  for (const item of allVectors) {
    const score = cosineSimilarity(newVector, item.vector);
    if (score > bestScore) {
      bestScore = score;
      bestDirectionId = item.directionId;
    }
  }

  return bestScore >= threshold ? bestDirectionId : null;
}

module.exports = {
  isModelLoaded,
  loadModel,
  encode,
  cosineSimilarity,
  buildOpportunityVectorText,
  findSimilarDirection,
};

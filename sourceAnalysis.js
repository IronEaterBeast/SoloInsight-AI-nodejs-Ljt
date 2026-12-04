const TYPES = ['demand', 'business', 'mixed'];

function analysisType(value = 'demand') {
  if (!TYPES.includes(value)) throw new Error('analysis_type 必须为 demand、business 或 mixed');
  return value;
}

function migrateSourceAnalysis(db) {
  if (!db.pragma('table_info(sources)').some(({ name }) => name === 'analysis_type')) {
    db.exec(`ALTER TABLE sources ADD COLUMN analysis_type TEXT NOT NULL DEFAULT 'demand'
      CHECK (analysis_type IN ('demand', 'business', 'mixed'))`);
  }
}

module.exports = { analysisType, migrateSourceAnalysis };

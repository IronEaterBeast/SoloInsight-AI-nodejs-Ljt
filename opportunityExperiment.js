const EXPERIMENT_FIELDS = ['hypothesis', 'action', 'pass_criteria', 'stop_condition'];

function normalizeExperiment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = EXPERIMENT_FIELDS.map((field) => typeof value[field] === 'string' ? value[field].trim().slice(0, 300) : '');
  if (fields.some((field) => !field)) return null;
  if (![1, 2, 3].includes(value.days) || typeof value.budget !== 'number' || !Number.isFinite(value.budget) || value.budget < 0 || value.budget > 100) return null;
  return { ...Object.fromEntries(EXPERIMENT_FIELDS.map((field, index) => [field, fields[index]])), days: value.days, budget: value.budget };
}

module.exports = { normalizeExperiment };

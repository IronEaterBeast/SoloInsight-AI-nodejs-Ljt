function calculateOpportunityScore(o) {
  const fields = [
    'solo_score',
    'automation_potential',
    'asset_potential',
    'sales_dependency',
    'speed_to_money',
    'competition_risk',
  ];
  const values = fields.map((field) => {
    const value = o[field];
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 && number <= 10 ? number : null;
  });
  if (values.some((value) => value === null)) return null;

  const [solo, automation, asset, sales, speed, competition] = values;

  return Number((
    solo * 0.22 +
    automation * 0.20 +
    asset * 0.20 +
    (10 - sales) * 0.15 +
    speed * 0.13 +
    (10 - competition) * 0.10
  ).toFixed(2));
}

function hardRejectOpportunity(o, rules = []) {
  return getHardRejectKeywords(o, rules).length > 0;
}

function getHardRejectKeywords(o, rules = []) {
  const text = [
    o.title,
    o.opportunity_type,
    o.target_user,
    o.pain_point,
    o.solution,
    o.business_model,
    o.traffic_channel,
    o.risk_points,
  ].filter(Boolean).join(' ').toLowerCase();

  return rules
    .filter((rule) => rule && rule.is_active !== 0)
    .map((rule) => {
      const keyword = String(rule.keyword || rule.pattern || '').trim().toLowerCase();
      return keyword && text.includes(keyword) ? keyword : '';
    })
    .filter(Boolean);
}

module.exports = {
  calculateOpportunityScore,
  hardRejectOpportunity,
  getHardRejectKeywords,
};

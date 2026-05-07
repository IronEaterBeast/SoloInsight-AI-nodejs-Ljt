function calculateOpportunityScore(o) {
  const solo = Number(o.solo_score || 0);
  const automation = Number(o.automation_potential || 0);
  const asset = Number(o.asset_potential || 0);
  const sales = Number(o.sales_dependency || 0);
  const speed = Number(o.speed_to_money || 0);
  const competition = Number(o.competition_risk || 0);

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
    .some((rule) => {
      const keyword = String(rule.keyword || rule.pattern || '').trim().toLowerCase();
      return keyword && text.includes(keyword);
    });
}

module.exports = {
  calculateOpportunityScore,
  hardRejectOpportunity,
};

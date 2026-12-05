const express = require('express');

function id(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('无效的 ID');
  return number;
}
function text(value, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) throw new Error('无效的文本');
  return value.trim();
}
function route(fn) {
  return async (req, res) => {
    try {
      const result = await fn(req, res);
      if (!res.destroyed && !res.headersSent) res.json(result);
    } catch (err) {
      if (!res.destroyed && !res.headersSent) res.status(err.status || 400).json({ error: err.message });
    }
  };
}
function createRouter(store) {
  const router = express.Router();
  const review = store.review;
  const pagination = ({ page }) => ({ limit: 50, offset: 50 * (Math.min(page === undefined ? 1 : id(page), 10000) - 1) });
  router.get('/projects', route(req => {
    const status = req.query.status || '';
    if (!['', 'unread', 'favorite', 'ignored'].includes(status)) throw new Error('无效的审核状态');
    const subject = req.query.subject ?? '';
    if (!['', 'suspected'].includes(subject)) throw new Error('无效的归属筛选');
    return review.list({ ...pagination(req.query), status, subject, q: text(req.query.q ?? '', 200) });
  }));
  router.get('/duplicates', route(req => review.duplicates(pagination(req.query))));
  router.get('/projects/:id', route(req => review.detail(id(req.params.id))));
  router.patch('/projects/:id', route(req => {
    const { name, status, china_notes } = req.body;
    if (status !== undefined && !['unread','favorite','ignored'].includes(status)) throw new Error('无效的审核状态');
    return review.edit(id(req.params.id), { status, name: name === undefined ? undefined : text(name, 160, true),
      china_notes: china_notes === undefined ? undefined : text(china_notes, 10000) });
  }));
  router.patch('/mentions/:id/subject', route(req => {
    const { state } = req.body;
    if (!['auto', 'primary', 'suspected'].includes(state)) throw new Error('无效的归属审核状态');
    review.reviewSubject(id(req.params.id), state);
    return { ok: true };
  }));
  router.patch('/evidence/:id', route(req => {
    if (typeof req.body.wrong !== 'boolean') throw new Error('wrong 必须为布尔值');
    review.reviewEvidence(id(req.params.id), req.body.wrong, text(req.body.note ?? '', 2000));
    return { ok: true };
  }));
  router.post('/projects/:id/merge', route(req => ({ mergeId: review.merge(id(req.body.fromId), id(req.params.id)) })));
  router.post('/projects/:id/merges/:mergeId/undo', route(req => ({ restoredId: review.undo(id(req.params.id), id(req.params.mergeId)) })));
  router.post('/projects/:id/split', route(req => {
    if (!Array.isArray(req.body.mentionIds)) throw new Error('缺少来源提及');
    return { projectId: review.split(id(req.params.id), [...new Set(req.body.mentionIds.map(id))], text(req.body.name, 160, true)) };
  }));
  router.get('/extractions', route(req => store.listExtractions({ ...pagination(req.query),
    url: text(req.query.url ?? '', 2048), sourceId: req.query.sourceId === undefined ? null : id(req.query.sourceId) })));
  router.get('/extractions/:id', route(req => {
    const { original_text, candidates_json, ...attempt } = store.getExtraction(id(req.params.id)) || {};
    if (!attempt.id) throw Object.assign(new Error('提取记录不存在'), { status: 404 });
    return { ...attempt, candidates: JSON.parse(candidates_json || '[]') };
  }));
  return router;
}
module.exports = { createRouter, route, id };

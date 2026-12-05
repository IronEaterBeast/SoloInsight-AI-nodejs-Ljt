const { httpUrl } = require('./extractor');
const { subjectAnchor } = require('./subject');

function initReview(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS business_projects_host ON business_projects(website_host);
    CREATE TABLE IF NOT EXISTS business_merges (
      id INTEGER PRIMARY KEY, from_id INTEGER NOT NULL REFERENCES business_projects(id),
      into_id INTEGER NOT NULL REFERENCES business_projects(id), created_at INTEGER NOT NULL, undone_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS business_active_merge ON business_merges(from_id) WHERE undone_at IS NULL;
    CREATE TABLE IF NOT EXISTS business_merge_mentions (
      merge_id INTEGER NOT NULL REFERENCES business_merges(id), mention_id INTEGER NOT NULL REFERENCES business_mentions(id),
      PRIMARY KEY(merge_id, mention_id)
    );
    CREATE TABLE IF NOT EXISTS business_blocked_hosts (host TEXT PRIMARY KEY);
  `);
  db.function('business_subject_anchor', { deterministic: true }, (name, title, url, heading) =>
    Number(subjectAnchor(name, title, url, heading)));
  // Use the original mention name, not a later edit to the canonical project name.
  const latestIdentity = `(SELECT x.id FROM business_evidence e JOIN business_extractions x ON x.id=e.extraction_id
    WHERE e.mention_id=m.id AND e.field='identity' ORDER BY e.extraction_id DESC,e.id DESC LIMIT 1)`;
  const suspected = `(CASE m.subject_review WHEN 'primary' THEN 0 WHEN 'suspected' THEN 1 ELSE
    NOT COALESCE((SELECT business_subject_anchor(m.name_key,x.title,COALESCE(NULLIF(x.page_url,''),m.url),x.subject_heading)
      FROM business_extractions x WHERE x.id=${latestIdentity}),0) END)`;
  const suspectCount = `(SELECT COUNT(*) FROM business_mentions m WHERE m.project_id=p.id AND ${suspected})`;
  const summary = db.prepare(`SELECT e.field, e.value, e.quote, e.is_wrong, x.title, x.source_name, x.page_url, m.url
    FROM business_mentions m JOIN business_evidence e ON e.mention_id=m.id
    JOIN business_extractions x ON x.id=e.extraction_id
    WHERE m.project_id=? AND e.field IN ('description','identity')
    ORDER BY CASE WHEN e.is_wrong=0 AND e.field='description' THEN 0
      WHEN e.is_wrong=0 AND e.field='identity' THEN 1 ELSE 2 END, e.extraction_id DESC,e.id DESC LIMIT 1`);
  const fallbackSource = db.prepare(`SELECT x.title,x.source_name,x.page_url,m.url
    FROM business_mentions m JOIN business_evidence e ON e.mention_id=m.id
    JOIN business_extractions x ON x.id=e.extraction_id
    WHERE m.project_id=? ORDER BY (length(trim(COALESCE(x.title,'')))>0) DESC,x.id DESC,e.id DESC LIMIT 1`);
  const validFields = db.prepare(`SELECT DISTINCT e.field FROM business_mentions m
    JOIN business_evidence e ON e.mention_id=m.id WHERE m.project_id=? AND e.is_wrong=0 AND e.field IN ('pricing','revenue','users')`);
  const active = `NOT EXISTS (SELECT 1 FROM business_merges bm WHERE bm.from_id=p.id AND bm.undone_at IS NULL)`;
  const selectAuto = db.prepare(`SELECT p.id FROM business_projects p WHERE p.website_host=? AND ${active}
    AND NOT EXISTS(SELECT 1 FROM business_blocked_hosts x WHERE x.host=p.website_host) LIMIT 2`);
  const getProject = db.prepare(`SELECT p.* FROM business_projects p WHERE p.id=? AND ${active}`);
  const getMentions = db.prepare(`SELECT m.*, ${suspected} AS subject_suspected FROM business_mentions m WHERE m.project_id=? ORDER BY m.id DESC`);
  const move = db.prepare('UPDATE business_mentions SET project_id=? WHERE project_id=? AND id=?');
  const touched = db.prepare('UPDATE business_projects SET updated_at=? WHERE id=?');
  const assertActive = (id) => { const p = getProject.get(id); if (!p) throw notFound('项目不存在或已被合并'); return p; };
  function notFound(message) { return Object.assign(new Error(message), { status: 404 }); }
  const block = db.prepare('INSERT OR IGNORE INTO business_blocked_hosts(host) VALUES (?)');

  return {
    autoTarget(websiteUrl) {
      const host = httpUrl(websiteUrl)?.hostname;
      if (!host) return null;
      const rows = selectAuto.all(host);
      return rows.length === 1 ? rows[0].id : null;
    },
    list({ q, status, limit, offset, subject = '' }) {
      const rows = db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM business_mentions m WHERE m.project_id=p.id) AS mention_count,
        ${suspectCount} AS suspected_mention_count
        FROM business_projects p WHERE ${active} AND (?='' OR p.status=?)
        AND (?='' OR instr(lower(p.name),lower(?))>0 OR instr(lower(p.website_host),lower(?))>0)
        ${subject === 'suspected' ? `AND ${suspectCount}>0` : ''}
        ORDER BY p.updated_at DESC,p.id DESC LIMIT ? OFFSET ?`).all(status, status, q, q, q, limit, offset);
      return rows.map(p => {
        const evidence = summary.get(p.id);
        const source = evidence && !evidence.is_wrong ? evidence : fallbackSource.get(p.id);
        const url = source?.page_url || source?.url || null;
        const hasEvidence = evidence && !evidence.is_wrong;
        return { ...p,
          summary: (hasEvidence ? evidence.field === 'description' ? evidence.value : evidence.quote : source?.title) || '',
          summary_field: hasEvidence ? evidence.field : source?.title ? 'title' : null,
          source_site: httpUrl(url)?.hostname ?? null, source_name: source?.source_name ?? null,
          source_title: source?.title ?? null, source_url: url,
          evidence_fields: validFields.pluck().all(p.id),
        };
      });
    },
    reviewSubject(id, state) {
      if (!db.prepare('UPDATE business_mentions SET subject_review=? WHERE id=?').run(state, id).changes) {
        throw notFound('来源提及不存在');
      }
    },
    duplicates({ limit, offset }) {
      // Suggestions never merge: identical display name or www/non-www equivalence.
      return db.prepare(`WITH available AS (SELECT p.* FROM business_projects p WHERE ${active} AND status!='ignored')
        SELECT a.id AS left_id,a.name AS left_name,a.website_host AS left_host,
          b.id AS right_id,b.name AS right_name,b.website_host AS right_host
        FROM available a JOIN available b ON a.id>b.id AND (lower(trim(a.name))=lower(trim(b.name)) OR
          (a.website_host IS NOT NULL AND b.website_host IS NOT NULL AND
          replace(a.website_host,'www.','')=replace(b.website_host,'www.','')))
        ORDER BY a.id DESC,b.id DESC LIMIT ? OFFSET ?`).all(limit, offset);
    },
    detail(id) {
      const project = assertActive(id);
      const evidence = db.prepare(`SELECT e.*, x.title, x.source_name, x.page_url, x.kind, x.finished_at
        FROM business_evidence e JOIN business_extractions x ON x.id=e.extraction_id
        WHERE e.mention_id=? ORDER BY e.extraction_id DESC,e.id`);
      return { ...project, mentions: getMentions.all(id).map(m => ({ ...m, evidence: evidence.all(m.id) })),
        merges: db.prepare(`SELECT b.*,p.name AS from_name FROM business_merges b JOIN business_projects p ON p.id=b.from_id
          WHERE b.into_id=? AND b.undone_at IS NULL ORDER BY b.id DESC`).all(id) };
    },
    edit(id, update) {
      const p = assertActive(id);
      db.prepare('UPDATE business_projects SET name=?,status=?,china_notes=?,updated_at=? WHERE id=?')
        .run(update.name ?? p.name, update.status ?? p.status, update.china_notes ?? p.china_notes, Date.now(), id);
      return getProject.get(id);
    },
    reviewEvidence: db.transaction((id, wrong, note) => {
      if (!db.prepare('UPDATE business_evidence SET is_wrong=?,review_note=?,reviewed_at=? WHERE id=?')
        .run(Number(wrong), note, Date.now(), id).changes) throw notFound('证据不存在');
      if (wrong) {
        const link = db.prepare(`SELECT value FROM business_evidence WHERE id=? AND field='website_candidate'`).get(id);
        const host = httpUrl(link?.value)?.hostname;
        if (host) block.run(host);
      }
    }),
    merge: db.transaction((from, into) => {
      if (from === into) throw new Error('不能合并同一项目');
      assertActive(from); assertActive(into);
      const now = Date.now();
      const id = db.prepare('INSERT INTO business_merges(from_id,into_id,created_at) VALUES (?,?,?)').run(from, into, now).lastInsertRowid;
      const journal = db.prepare('INSERT INTO business_merge_mentions(merge_id,mention_id) VALUES (?,?)');
      for (const mention of getMentions.all(from)) {
        journal.run(id, mention.id);
        move.run(into, from, mention.id);
      }
      touched.run(now, into);
      return id;
    }),
    undo: db.transaction((into, mergeId) => {
      const target = assertActive(into);
      const entry = db.prepare(`SELECT * FROM business_merges WHERE id=? AND into_id=? AND undone_at IS NULL`).get(mergeId, into);
      if (!entry) throw notFound('合并记录不存在');
      const mentions = db.prepare(`SELECT mention_id FROM business_merge_mentions WHERE merge_id=?`).all(mergeId);
      for (const { mention_id } of mentions) {
        if (!move.run(entry.from_id, into, mention_id).changes) throw new Error('来源归属已变化，无法撤销');
      }
      const now = Date.now();
      db.prepare('UPDATE business_merges SET undone_at=? WHERE id=?').run(now, mergeId);
      const original = assertActive(entry.from_id);
      for (const host of [target.website_host, original.website_host].filter(Boolean)) block.run(host);
      touched.run(now, into); touched.run(now, entry.from_id);
      return entry.from_id;
    }),
    split: db.transaction((id, mentionIds, name) => {
      const project = assertActive(id);
      const mentions = getMentions.all(id);
      if (!mentionIds.length || mentionIds.length >= mentions.length || mentionIds.some(key => !mentions.some(m => m.id === key))) {
        throw new Error('请选择部分属于该项目的来源提及');
      }
      if (db.prepare(`SELECT 1 FROM business_merges WHERE into_id=? AND undone_at IS NULL`).get(id)) {
        throw new Error('请先撤销该项目的人工合并，再拆分来源');
      }
      const now = Date.now();
      const newId = db.prepare('INSERT INTO business_projects(name,created_at,updated_at) VALUES (?,?,?)').run(name, now, now).lastInsertRowid;
      for (const key of mentionIds) move.run(newId, id, key);
      if (project.website_host) block.run(project.website_host);
      touched.run(now, id);
      return newId;
    }),
  };
}

module.exports = { initReview };

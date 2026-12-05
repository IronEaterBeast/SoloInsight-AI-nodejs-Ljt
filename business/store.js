const { initReview } = require('./review');
const { httpUrl } = require('./extractor');

// These aliases are internal SQL identifiers, never request input.
function businessPending(alias) {
  return `NOT EXISTS(SELECT 1 FROM business_extractions b WHERE b.source_id=${alias}.source_id AND b.url=${alias}.url AND (b.kind='auto' OR b.status='running'))`;
}
function businessObservationFilter(alias, sourceAlias) {
  return `(${sourceAlias}.analysis_type != 'business' OR ${businessPending(alias)})`;
}

function createStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS business_extractions (
      id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, source_name TEXT NOT NULL, url TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('auto','snapshot','recrawl')),
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed','canceled')),
      title TEXT, page_url TEXT, text_snapshot TEXT, original_text TEXT, candidates_json TEXT,
      model TEXT, error_code TEXT, parent_id INTEGER REFERENCES business_extractions(id),
      created_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS business_auto_once ON business_extractions(source_id,url) WHERE kind='auto';
    CREATE UNIQUE INDEX IF NOT EXISTS business_running_once ON business_extractions(source_id,url) WHERE status='running';
    CREATE TABLE IF NOT EXISTS business_projects (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, website_url TEXT, website_host TEXT,
      status TEXT NOT NULL DEFAULT 'unread' CHECK(status IN ('unread','favorite','ignored')),
      china_notes TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS business_mentions (
      id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES business_projects(id),
      source_id INTEGER NOT NULL, url TEXT NOT NULL, name_key TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(source_id,url,name_key)
    );
    CREATE INDEX IF NOT EXISTS business_mentions_project ON business_mentions(project_id);
    CREATE TABLE IF NOT EXISTS business_evidence (
      id INTEGER PRIMARY KEY, mention_id INTEGER NOT NULL REFERENCES business_mentions(id),
      extraction_id INTEGER NOT NULL REFERENCES business_extractions(id),
      field TEXT NOT NULL, value TEXT NOT NULL, quote TEXT NOT NULL, quote_offset INTEGER NOT NULL,
      is_wrong INTEGER NOT NULL DEFAULT 0, review_note TEXT NOT NULL DEFAULT '', reviewed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS business_evidence_mention ON business_evidence(mention_id,extraction_id);
  `);
  // Additive migration: never rewrite historical extractions or project evidence.
  if (!db.pragma('table_info(business_extractions)').some(column => column.name === 'subject_heading')) {
    db.exec('ALTER TABLE business_extractions ADD COLUMN subject_heading TEXT');
  }
  if (!db.pragma('table_info(business_mentions)').some(column => column.name === 'subject_review')) {
    db.exec("ALTER TABLE business_mentions ADD COLUMN subject_review TEXT NOT NULL DEFAULT 'auto' CHECK(subject_review IN ('auto','primary','suspected'))");
  }
  const review = initReview(db);
  const claim = db.prepare(`INSERT INTO business_extractions(source_id,source_name,url,kind,status,model,parent_id,created_at)
    VALUES (@sourceId,@sourceName,@url,@kind,'running',@model,@parentId,@now)
    ON CONFLICT DO NOTHING RETURNING id`);
  const finish = db.prepare(`UPDATE business_extractions SET status=?, error_code=?, finished_at=? WHERE id=? AND status='running'`);
  const setSnapshot = db.prepare(`UPDATE business_extractions SET title=@title,page_url=@pageUrl,text_snapshot=@text,
    original_text=@originalText,subject_heading=@heading,candidates_json=@candidates WHERE id=@id AND status='running'`);
  const findMention = db.prepare(`SELECT id FROM business_mentions WHERE source_id=? AND url=? AND name_key=?`);
  const insertProject = db.prepare(`INSERT INTO business_projects(name,website_url,website_host,created_at,updated_at) VALUES (?,?,?,?,?)`);
  const insertMention = db.prepare(`INSERT INTO business_mentions(project_id,source_id,url,name_key,created_at) VALUES (?,?,?,?,?)`);
  const touchProject = db.prepare(`UPDATE business_projects SET updated_at=? WHERE id=(SELECT project_id FROM business_mentions WHERE id=?)`);
  const insertEvidence = db.prepare(`INSERT INTO business_evidence(mention_id,extraction_id,field,value,quote,quote_offset) VALUES (?,?,?,?,?,?)`);
  const getExtraction = db.prepare(`SELECT * FROM business_extractions WHERE id=?`);
  return {
    review,
    claim({ source, url, kind, model, parentId = null }) {
      return claim.get({ sourceId: source.id, sourceName: source.name, url, kind, model, parentId, now: Date.now() })?.id;
    },
    recoverInterrupted() {
      db.prepare(`UPDATE business_extractions SET status='failed', error_code='interrupted', finished_at=? WHERE status='running'`).run(Date.now());
    },
    finish(id, status, error = null) { finish.run(status, error, Date.now(), id); },
    setSnapshot(id, snapshot) { setSnapshot.run({ ...snapshot, id, heading: snapshot.heading ?? null, candidates: JSON.stringify(snapshot.candidates) }); },
    getExtraction(id) { return getExtraction.get(id); },
    listExtractions({ limit, offset, sourceId, url }) {
      return db.prepare(`SELECT id,source_id,source_name,url,kind,status,title,model,error_code,parent_id,created_at,finished_at,
        (length(trim(COALESCE(text_snapshot,''))) > 0) AS has_snapshot
        FROM business_extractions WHERE (? IS NULL OR source_id=?) AND (?='' OR url=?)
        ORDER BY id DESC LIMIT ? OFFSET ?`).all(sourceId, sourceId, url, url, limit, offset);
    },
    complete: db.transaction((id, projects) => {
      const attempt = getExtraction.get(id);
      if (attempt?.status !== 'running') throw new Error('商业提取认领已失效');
      const now = Date.now();
      for (const project of projects) {
        let mentionId = findMention.get(attempt.source_id, attempt.url, project.nameKey)?.id;
        if (!mentionId) {
          const host = httpUrl(project.websiteUrl)?.hostname ?? null;
          const projectId = review.autoTarget(project.websiteUrl) ?? insertProject.run(project.name, project.websiteUrl, host, now, now).lastInsertRowid;
          mentionId = insertMention.run(projectId, attempt.source_id, attempt.url, project.nameKey, now).lastInsertRowid;
        }
        touchProject.run(now, mentionId);
        if (project.websiteUrl) {
          const candidate = JSON.parse(attempt.candidates_json || '[]').find(link => link.url === project.websiteUrl);
          if (candidate) insertEvidence.run(mentionId, id, 'website_candidate', candidate.url, candidate.label, -1);
        }
        for (const { field, value, quote, offset } of project.evidence) insertEvidence.run(mentionId, id, field, value, quote, offset);
      }
      finish.run('completed', null, now, id);
    }),
    due(source, limit, delayHours, { pageId = null, outside = null, includeDemand = true } = {}) {
      if (limit <= 0) return [];
      const wherePage = pageId ? 'AND s.page_id=?' : outside?.length
        ? `AND (s.page_id IS NULL OR s.page_id NOT IN (${outside.map(() => '?').join(',')}))` : '';
      return db.prepare(`SELECT s.url, s.page_id, s.discovered_at,
        ${businessPending('s')} AS business_due,
        (? AND NOT EXISTS(SELECT 1 FROM posts p WHERE p.url=s.url AND p.analysis_status IN ('completed','legacy'))) AS demand_due
        FROM seen_urls s WHERE s.source_id=? ${wherePage} AND s.status='observing' AND s.discovered_at + ? <= ?
        AND (business_due OR demand_due) ORDER BY s.discovered_at DESC,s.url ASC LIMIT ?`)
        .all(Number(includeDemand && source.analysis_type === 'mixed'), source.id, ...(pageId ? [pageId] : outside ?? []), delayHours * 3600000, Date.now(), limit);
    },
  };
}

module.exports = { createStore, businessObservationFilter };

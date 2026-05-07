const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

const dbPath = config.DB_PATH || './data/opportunity.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('foreign_keys = ON');

function nowUtc() {
  return new Date().toISOString();
}

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      is_active INTEGER DEFAULT 1,
      hit_rate REAL DEFAULT 0.0,
      max_pages INTEGER DEFAULT 3,
      last_crawled_at TEXT,
      deleted_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS url_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      rule_type TEXT NOT NULL,
      match_type TEXT NOT NULL,
      pattern TEXT NOT NULL,
      description TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (source_id) REFERENCES sources(id)
    );

    CREATE TABLE IF NOT EXISTS content_clean_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      rule_type TEXT NOT NULL,
      pattern TEXT NOT NULL,
      description TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (source_id) REFERENCES sources(id)
    );

    CREATE TABLE IF NOT EXISTS seen_urls (
      url TEXT PRIMARY KEY,
      source_id INTEGER,
      seen_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS directions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      summary TEXT,
      required_skills TEXT,
      required_capital TEXT,
      solo_score INTEGER,
      risk_points TEXT,
      label TEXT DEFAULT 'pending',
      label_updated_at TEXT,
      post_count INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER,
      url TEXT NOT NULL UNIQUE,
      title TEXT,
      content TEXT,
      raw_content TEXT,
      direction_id INTEGER,
      is_valuable INTEGER DEFAULT 0,
      crawled_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (source_id) REFERENCES sources(id),
      FOREIGN KEY (direction_id) REFERENCES directions(id)
    );

    CREATE TABLE IF NOT EXISTS post_directions (
      post_id INTEGER NOT NULL,
      direction_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (post_id, direction_id),
      FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
      FOREIGN KEY (direction_id) REFERENCES directions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS vectors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      direction_id INTEGER NOT NULL UNIQUE,
      vector TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (direction_id) REFERENCES directions(id)
    );
  `);

  const sourceColumns = db.prepare('PRAGMA table_info(sources)').all().map((column) => column.name);
  if (!sourceColumns.includes('max_pages')) {
    db.exec('ALTER TABLE sources ADD COLUMN max_pages INTEGER DEFAULT 3');
  }
  if (!sourceColumns.includes('deleted_at')) {
    db.exec('ALTER TABLE sources ADD COLUMN deleted_at TEXT');
  }

  db.exec(`
    INSERT OR IGNORE INTO post_directions (post_id, direction_id)
    SELECT id, direction_id
    FROM posts
    WHERE direction_id IS NOT NULL;

    INSERT OR IGNORE INTO post_directions (post_id, direction_id)
    SELECT p.id, d.id
    FROM directions d
    JOIN posts p
      ON p.title = d.title
      OR instr(COALESCE(p.content, ''), d.title) > 0
    WHERE NOT EXISTS (
      SELECT 1
      FROM post_directions pd
      WHERE pd.direction_id = d.id
    );

    UPDATE directions
    SET post_count = COALESCE((
      SELECT COUNT(*)
      FROM post_directions
      WHERE post_directions.direction_id = directions.id
    ), 0);
  `);
}

function addSource(name, url, maxPages = 3) {
  const existing = db.prepare('SELECT * FROM sources WHERE url = ?').get(url);
  if (existing) {
    if (existing.deleted_at) {
      db
        .prepare('UPDATE sources SET name = ?, max_pages = ?, is_active = 1, deleted_at = NULL WHERE id = ?')
        .run(name, maxPages, existing.id);
      return {
        ...db.prepare('SELECT * FROM sources WHERE id = ?').get(existing.id),
        restored: true,
      };
    }

    return {
      ...existing,
      restored: false,
    };
  }

  const stmt = db.prepare('INSERT INTO sources (name, url, max_pages) VALUES (?, ?, ?)');
  const info = stmt.run(name, url, maxPages);
  return {
    ...db.prepare('SELECT * FROM sources WHERE id = ?').get(info.lastInsertRowid),
    restored: false,
  };
}

function getSources() {
  return db.prepare(`
    SELECT
      s.*,
      COUNT(DISTINCT su.url) AS seen_url_count,
      COUNT(DISTINCT p.id) AS post_count,
      COUNT(DISTINCT CASE WHEN p.is_valuable = 1 THEN p.id END) AS valuable_post_count
    FROM sources s
    LEFT JOIN seen_urls su ON su.source_id = s.id
    LEFT JOIN posts p ON p.source_id = s.id
    WHERE s.deleted_at IS NULL
    GROUP BY s.id
    ORDER BY s.created_at DESC, s.id DESC
  `).all();
}

function getSourceById(id) {
  return db.prepare('SELECT * FROM sources WHERE id = ? AND deleted_at IS NULL').get(id);
}

function toggleSource(id, isActive) {
  return db.prepare('UPDATE sources SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, id);
}

function updateSourceMaxPages(id, maxPages) {
  return db.prepare('UPDATE sources SET max_pages = ? WHERE id = ?').run(maxPages, id);
}

function updateSourceStats(id, hitRate) {
  return db
    .prepare('UPDATE sources SET hit_rate = ?, last_crawled_at = ? WHERE id = ?')
    .run(hitRate, nowUtc(), id);
}

function clearSourceCollectedData(sourceId) {
  const clearData = db.transaction((id) => {
    const affectedDirections = db
      .prepare(`
        SELECT DISTINCT pd.direction_id
        FROM post_directions pd
        JOIN posts p ON p.id = pd.post_id
        WHERE p.source_id = ?
      `)
      .all(id)
      .map((row) => row.direction_id);

    db
      .prepare('DELETE FROM post_directions WHERE post_id IN (SELECT id FROM posts WHERE source_id = ?)')
      .run(id);
    const deletedPosts = db.prepare('DELETE FROM posts WHERE source_id = ?').run(id).changes;
    const deletedSeenUrls = db.prepare('DELETE FROM seen_urls WHERE source_id = ?').run(id).changes;

    const postCountStmt = db.prepare('SELECT COUNT(*) AS count FROM post_directions WHERE direction_id = ?');
    const updateCountStmt = db.prepare('UPDATE directions SET post_count = ? WHERE id = ?');
    for (const directionId of affectedDirections) {
      const postCount = postCountStmt.get(directionId).count;
      updateCountStmt.run(postCount, directionId);
    }

    db.prepare('UPDATE sources SET hit_rate = 0, last_crawled_at = NULL WHERE id = ?').run(id);

    return {
      deletedPosts,
      deletedSeenUrls,
      updatedDirections: affectedDirections.length,
    };
  });

  return clearData(sourceId);
}

function deleteSource(sourceId) {
  const deleteData = db.transaction((id) => {
    const result = db.prepare('UPDATE sources SET deleted_at = ? WHERE id = ?').run(nowUtc(), id);

    return {
      softDeletedSources: result.changes,
    };
  });

  return deleteData(sourceId);
}

function getSourceCollectedUrls(sourceId, page = 1, pageSize = 20) {
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safePageSize;

  const baseCte = `
    WITH collected AS (
      SELECT url, seen_at AS collected_at
      FROM seen_urls
      WHERE source_id = @sourceId
      UNION ALL
      SELECT url, crawled_at AS collected_at
      FROM posts
      WHERE source_id = @sourceId
    ),
    grouped AS (
      SELECT url, MAX(collected_at) AS collected_at
      FROM collected
      GROUP BY url
    )
  `;

  const total = db
    .prepare(`${baseCte} SELECT COUNT(*) AS count FROM grouped`)
    .get({ sourceId }).count;

  const items = db
    .prepare(`
      ${baseCte}
      SELECT
        g.url,
        g.collected_at,
        p.title,
        p.is_valuable,
        p.crawled_at,
        linked.direction_ids,
        linked.direction_titles,
        linked.direction_labels,
        linked.direction_ids AS direction_id,
        linked.direction_titles AS direction_title,
        linked.direction_labels AS direction_label
      FROM grouped g
      LEFT JOIN posts p ON p.source_id = @sourceId AND p.url = g.url
      LEFT JOIN (
        SELECT
          pd.post_id,
          GROUP_CONCAT(d.id, '||') AS direction_ids,
          GROUP_CONCAT(d.title, '||') AS direction_titles,
          GROUP_CONCAT(d.label, '||') AS direction_labels
        FROM post_directions pd
        JOIN directions d ON d.id = pd.direction_id
        GROUP BY pd.post_id
      ) linked ON linked.post_id = p.id
      ORDER BY g.collected_at DESC, g.url DESC
      LIMIT @limit OFFSET @offset
    `)
    .all({
      sourceId,
      limit: safePageSize,
      offset,
    });

  return {
    items,
    total,
    page: safePage,
    pageSize: safePageSize,
    totalPages: Math.max(1, Math.ceil(total / safePageSize)),
  };
}

function urlSeen(url) {
  const row = db.prepare('SELECT 1 FROM seen_urls WHERE url = ?').get(url);
  return Boolean(row);
}

function markUrlsSeen(urls, sourceId) {
  if (!Array.isArray(urls) || urls.length === 0) return;

  const stmt = db.prepare('INSERT OR IGNORE INTO seen_urls (url, source_id) VALUES (?, ?)');
  const insertMany = db.transaction((items) => {
    for (const url of items) {
      stmt.run(url, sourceId);
    }
  });

  insertMany(urls);
}

function postExists(url) {
  const row = db.prepare('SELECT 1 FROM posts WHERE url = ?').get(url);
  return Boolean(row);
}

function addPost(sourceId, url, title, content, rawContent, directionId, isValuable) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO posts
      (source_id, url, title, content, raw_content, direction_id, is_valuable)
    VALUES
      (?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    sourceId,
    url,
    title,
    content,
    rawContent,
    directionId,
    isValuable ? 1 : 0,
  );

  const post = db.prepare('SELECT id FROM posts WHERE url = ?').get(url);
  if (post && directionId) {
    addPostDirection(post.id, directionId);
  }

  return post;
}

function addDirection(title, summary, requiredSkills, requiredCapital, soloScore, riskPoints) {
  const stmt = db.prepare(`
    INSERT INTO directions
      (title, summary, required_skills, required_capital, solo_score, risk_points)
    VALUES
      (?, ?, ?, ?, ?, ?)
  `);

  const skills = Array.isArray(requiredSkills) ? JSON.stringify(requiredSkills) : requiredSkills;
  const info = stmt.run(title, summary, skills, requiredCapital, soloScore, riskPoints);
  return Number(info.lastInsertRowid);
}

function getAllDirectionVectors() {
  const rows = db.prepare('SELECT direction_id, vector FROM vectors').all();
  return rows.map((row) => ({
    directionId: row.direction_id,
    vector: JSON.parse(row.vector),
  }));
}

function addVector(directionId, vectorArray) {
  return db
    .prepare('INSERT OR REPLACE INTO vectors (direction_id, vector) VALUES (?, ?)')
    .run(directionId, JSON.stringify(vectorArray));
}

function updateDirectionLabel(directionId, label) {
  return db
    .prepare('UPDATE directions SET label = ?, label_updated_at = ? WHERE id = ?')
    .run(label, nowUtc(), directionId);
}

function incrementDirectionPostCount(directionId) {
  return db
    .prepare('UPDATE directions SET post_count = post_count + 1 WHERE id = ?')
    .run(directionId);
}

function refreshDirectionPostCount(directionId) {
  return db
    .prepare(`
      UPDATE directions
      SET post_count = (
        SELECT COUNT(*)
        FROM post_directions
        WHERE direction_id = ?
      )
      WHERE id = ?
    `)
    .run(directionId, directionId);
}

function addPostDirection(postId, directionId) {
  const result = db
    .prepare('INSERT OR IGNORE INTO post_directions (post_id, direction_id) VALUES (?, ?)')
    .run(postId, directionId);

  refreshDirectionPostCount(directionId);
  return result;
}

function parseDirection(row) {
  if (!row) return row;

  let requiredSkills = row.required_skills;
  try {
    requiredSkills = requiredSkills ? JSON.parse(requiredSkills) : [];
  } catch (err) {
    requiredSkills = requiredSkills ? [requiredSkills] : [];
  }

  return {
    ...row,
    required_skills: requiredSkills,
  };
}

function getDirectionsByLabel(label) {
  const directions = db
    .prepare('SELECT * FROM directions WHERE label = ? ORDER BY created_at DESC, id DESC')
    .all(label)
    .map(parseDirection);

  const postsStmt = db.prepare(`
    SELECT p.url
    FROM posts p
    JOIN post_directions pd ON pd.post_id = p.id
    WHERE pd.direction_id = ?
    ORDER BY p.crawled_at DESC, p.id DESC
  `);
  return directions.map((direction) => ({
    ...direction,
    post_urls: postsStmt.all(direction.id).map((post) => post.url),
  }));
}

function getDirectionsByLabelPaged(label, page = 1, pageSize = 20) {
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safePageSize;

  const total = db
    .prepare('SELECT COUNT(*) AS count FROM directions WHERE label = ?')
    .get(label).count;

  const directions = db
    .prepare(`
      SELECT *
      FROM directions
      WHERE label = @label
      ORDER BY created_at DESC, id DESC
      LIMIT @limit OFFSET @offset
    `)
    .all({
      label,
      limit: safePageSize,
      offset,
    })
    .map(parseDirection);

  const postsStmt = db.prepare(`
    SELECT p.url
    FROM posts p
    JOIN post_directions pd ON pd.post_id = p.id
    WHERE pd.direction_id = ?
    ORDER BY p.crawled_at DESC, p.id DESC
  `);

  return {
    items: directions.map((direction) => ({
      ...direction,
      post_urls: postsStmt.all(direction.id).map((post) => post.url),
    })),
    total,
    page: safePage,
    pageSize: safePageSize,
    totalPages: Math.max(1, Math.ceil(total / safePageSize)),
  };
}

function getAllDirectionsPaged(page = 1, pageSize = 20) {
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safePageSize;

  const total = db
    .prepare('SELECT COUNT(*) AS count FROM directions')
    .get().count;

  const directions = db
    .prepare(`
      SELECT *
      FROM directions
      ORDER BY created_at DESC, id DESC
      LIMIT @limit OFFSET @offset
    `)
    .all({
      limit: safePageSize,
      offset,
    })
    .map(parseDirection);

  const postsStmt = db.prepare(`
    SELECT p.url
    FROM posts p
    JOIN post_directions pd ON pd.post_id = p.id
    WHERE pd.direction_id = ?
    ORDER BY p.crawled_at DESC, p.id DESC
  `);

  return {
    items: directions.map((direction) => ({
      ...direction,
      post_urls: postsStmt.all(direction.id).map((post) => post.url),
    })),
    total,
    page: safePage,
    pageSize: safePageSize,
    totalPages: Math.max(1, Math.ceil(total / safePageSize)),
  };
}

function getDirectionPosts(directionId, page = 1, pageSize = 20) {
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safePageSize;

  const total = db
    .prepare('SELECT COUNT(*) AS count FROM post_directions WHERE direction_id = ?')
    .get(directionId).count;

  const items = db
    .prepare(`
      SELECT
        p.id,
        p.url,
        p.title,
        p.is_valuable,
        p.crawled_at,
        s.id AS source_id,
        s.name AS source_name,
        s.url AS source_url
      FROM posts p
      JOIN post_directions pd ON pd.post_id = p.id
      LEFT JOIN sources s ON s.id = p.source_id
      WHERE pd.direction_id = @directionId
      ORDER BY p.crawled_at DESC, p.id DESC
      LIMIT @limit OFFSET @offset
    `)
    .all({
      directionId,
      limit: safePageSize,
      offset,
    });

  return {
    items,
    total,
    page: safePage,
    pageSize: safePageSize,
    totalPages: Math.max(1, Math.ceil(total / safePageSize)),
  };
}

function getRejectedSummary() {
  const rows = db
    .prepare(`
      SELECT title, summary, risk_points
      FROM directions
      WHERE label = 'rejected'
      ORDER BY label_updated_at DESC, created_at DESC
      LIMIT 50
    `)
    .all();

  return rows
    .map((row) => [row.title, row.summary, row.risk_points].filter(Boolean).join('：'))
    .join('\n');
}

function getStats() {
  const totalPosts = db.prepare('SELECT COUNT(*) AS count FROM posts').get().count;
  const totalDirections = db.prepare('SELECT COUNT(*) AS count FROM directions').get().count;
  const labelRows = db
    .prepare('SELECT label, COUNT(*) AS count FROM directions GROUP BY label')
    .all();

  const stats = {
    totalPosts,
    totalDirections,
    pending: 0,
    focus: 0,
    consider: 0,
    later: 0,
    rejected: 0,
  };

  for (const row of labelRows) {
    if (Object.prototype.hasOwnProperty.call(stats, row.label)) {
      stats[row.label] = row.count;
    }
  }

  return stats;
}

function addUrlRule(sourceId, ruleType, matchType, pattern, description) {
  const stmt = db.prepare(`
    INSERT INTO url_rules
      (source_id, rule_type, match_type, pattern, description)
    VALUES
      (?, ?, ?, ?, ?)
  `);
  return stmt.run(sourceId, ruleType, matchType, pattern, description);
}

function getUrlRules(sourceId) {
  return db
    .prepare('SELECT * FROM url_rules WHERE source_id = ? ORDER BY created_at DESC, id DESC')
    .all(sourceId);
}

function toggleUrlRule(id, isActive) {
  return db.prepare('UPDATE url_rules SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, id);
}

function deleteUrlRule(id) {
  return db.prepare('DELETE FROM url_rules WHERE id = ?').run(id);
}

function addCleanRule(sourceId, ruleType, pattern, description) {
  const stmt = db.prepare(`
    INSERT INTO content_clean_rules
      (source_id, rule_type, pattern, description)
    VALUES
      (?, ?, ?, ?)
  `);
  return stmt.run(sourceId, ruleType, pattern, description);
}

function getCleanRules(sourceId) {
  return db
    .prepare('SELECT * FROM content_clean_rules WHERE source_id = ? ORDER BY created_at DESC, id DESC')
    .all(sourceId);
}

function toggleCleanRule(id, isActive) {
  return db.prepare('UPDATE content_clean_rules SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, id);
}

function deleteCleanRule(id) {
  return db.prepare('DELETE FROM content_clean_rules WHERE id = ?').run(id);
}

module.exports = {
  initDb,
  addSource,
  getSources,
  getSourceById,
  toggleSource,
  updateSourceMaxPages,
  updateSourceStats,
  clearSourceCollectedData,
  deleteSource,
  getSourceCollectedUrls,
  urlSeen,
  markUrlsSeen,
  postExists,
  addPost,
  addDirection,
  getAllDirectionVectors,
  addVector,
  updateDirectionLabel,
  incrementDirectionPostCount,
  refreshDirectionPostCount,
  addPostDirection,
  getDirectionsByLabel,
  getDirectionsByLabelPaged,
  getAllDirectionsPaged,
  getDirectionPosts,
  getRejectedSummary,
  getStats,
  addUrlRule,
  getUrlRules,
  toggleUrlRule,
  deleteUrlRule,
  addCleanRule,
  getCleanRules,
  toggleCleanRule,
  deleteCleanRule,
};

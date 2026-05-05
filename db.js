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
      last_crawled_at TEXT,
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

    CREATE TABLE IF NOT EXISTS vectors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      direction_id INTEGER NOT NULL UNIQUE,
      vector TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (direction_id) REFERENCES directions(id)
    );
  `);
}

function addSource(name, url) {
  const existing = db.prepare('SELECT * FROM sources WHERE url = ?').get(url);
  if (existing) {
    return existing;
  }

  const stmt = db.prepare('INSERT INTO sources (name, url) VALUES (?, ?)');
  const info = stmt.run(name, url);
  return db.prepare('SELECT * FROM sources WHERE id = ?').get(info.lastInsertRowid);
}

function getSources() {
  return db.prepare('SELECT * FROM sources ORDER BY created_at DESC, id DESC').all();
}

function toggleSource(id, isActive) {
  return db.prepare('UPDATE sources SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, id);
}

function updateSourceStats(id, hitRate) {
  return db
    .prepare('UPDATE sources SET hit_rate = ?, last_crawled_at = ? WHERE id = ?')
    .run(hitRate, nowUtc(), id);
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

  return stmt.run(
    sourceId,
    url,
    title,
    content,
    rawContent,
    directionId,
    isValuable ? 1 : 0,
  );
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

  const postsStmt = db.prepare('SELECT url FROM posts WHERE direction_id = ? ORDER BY crawled_at DESC, id DESC');
  return directions.map((direction) => ({
    ...direction,
    post_urls: postsStmt.all(direction.id).map((post) => post.url),
  }));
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
  toggleSource,
  updateSourceStats,
  urlSeen,
  markUrlsSeen,
  postExists,
  addPost,
  addDirection,
  getAllDirectionVectors,
  addVector,
  updateDirectionLabel,
  incrementDirectionPostCount,
  getDirectionsByLabel,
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

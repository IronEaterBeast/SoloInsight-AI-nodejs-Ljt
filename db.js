const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createStore: createBusinessStore, businessObservationFilter } = require('./business/store');
const { normalizeExperiment } = require('./opportunityExperiment');
const config = require('./config');

const dbPath = config.DB_PATH || './data/opportunity.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('foreign_keys = ON');

function nowTimestamp() {
  return Date.now();
}

function toTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;

  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1000000000000 ? Math.round(value * 1000) : Math.round(value);
  }

  const text = String(value).trim();
  if (!text) return null;

  if (/^\d+(\.\d+)?$/.test(text)) {
    const number = Number(text);
    if (Number.isFinite(number)) {
      return number < 1000000000000 ? Math.round(number * 1000) : Math.round(number);
    }
  }

  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text)
    ? `${text.replace(' ', 'T')}Z`
    : text;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function getMeta(key) {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_metadata'")
    .get();
  if (!table) return null;
  const row = db.prepare('SELECT value FROM app_metadata WHERE key = ?').get(key);
  return row?.value ?? null;
}

function tableExists(name) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function setMeta(key, value) {
  db.prepare(`
    INSERT INTO app_metadata (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function getAppSetting(key) {
  return getMeta(String(key || '').trim());
}

function setAppSetting(key, value) {
  const normalizedKey = String(key || '').trim();
  if (!normalizedKey) throw new Error('app setting key is required');
  setMeta(normalizedKey, value);
}

function migrateTimestampColumn(table, column) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((item) => item.name);
  if (!columns.includes(column)) return;

  const rows = db.prepare(`SELECT rowid AS __rowid, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`).all();
  const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  const migrate = db.transaction((items) => {
    for (const row of items) {
      const timestamp = toTimestamp(row.value);
      if (timestamp !== null) {
        update.run(timestamp, row.__rowid);
      }
    }
  });

  migrate(rows);
}

function migrateTimestampColumns() {
  const columnsByTable = {
    crawl_sites: ['created_at', 'updated_at', 'deleted_at'],
    sources: ['last_crawled_at', 'last_discovered_at', 'last_analyzed_at', 'deleted_at', 'created_at'],
    crawl_pages: ['created_at', 'updated_at', 'deleted_at'],
    url_rules: ['created_at'],
    content_clean_rules: ['created_at'],
    seen_urls: ['seen_at', 'discovered_at', 'processed_at'],
    posts: ['crawled_at'],
    opportunities: ['created_at'],
    post_opportunities: ['created_at'],
    post_ai_analyses: ['created_at'],
    post_ai_opportunity_results: ['created_at'],
    opportunity_vectors: ['created_at'],
    hard_reject_rules: ['created_at'],
    ai_request_logs: ['created_at'],
    radar_projects: ['created_at', 'updated_at', 'deleted_at'],
    radar_sources: ['created_at', 'updated_at', 'deleted_at'],
    radar_pages: ['created_at', 'updated_at', 'deleted_at'],
    radar_extract_rules: ['created_at', 'updated_at'],
    radar_runs: ['started_at', 'finished_at'],
    radar_raw_items: ['first_seen_at', 'last_seen_at'],
    radar_entities: ['created_at', 'updated_at', 'deleted_at'],
    radar_entity_aliases: ['created_at'],
    radar_observations: ['first_seen_at', 'last_seen_at'],
  };

  for (const [table, columns] of Object.entries(columnsByTable)) {
    for (const column of columns) {
      migrateTimestampColumn(table, column);
    }
  }
}

function fixPreviouslyLocalParsedUtcTimestamps() {
  const migrationKey = 'fix_sqlite_utc_timestamps_20260509';
  if (getMeta(migrationKey) === 'done') return;

  const columnsByTable = {
    crawl_sites: ['created_at', 'updated_at', 'deleted_at'],
    sources: ['last_crawled_at', 'last_discovered_at', 'last_analyzed_at', 'deleted_at', 'created_at'],
    crawl_pages: ['created_at', 'updated_at', 'deleted_at'],
    url_rules: ['created_at'],
    content_clean_rules: ['created_at'],
    seen_urls: ['seen_at', 'discovered_at', 'processed_at'],
    posts: ['crawled_at'],
    opportunities: ['created_at'],
    post_opportunities: ['created_at'],
    post_ai_analyses: ['created_at'],
    post_ai_opportunity_results: ['created_at'],
    opportunity_vectors: ['created_at'],
    hard_reject_rules: ['created_at'],
    ai_request_logs: ['created_at'],
    radar_projects: ['created_at', 'updated_at', 'deleted_at'],
    radar_sources: ['created_at', 'updated_at', 'deleted_at'],
    radar_pages: ['created_at', 'updated_at', 'deleted_at'],
    radar_extract_rules: ['created_at', 'updated_at'],
    radar_runs: ['started_at', 'finished_at'],
    radar_raw_items: ['first_seen_at', 'last_seen_at'],
    radar_entities: ['created_at', 'updated_at', 'deleted_at'],
    radar_entity_aliases: ['created_at'],
    radar_observations: ['first_seen_at', 'last_seen_at'],
  };

  const updateColumn = db.transaction((table, column) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((item) => item.name);
    if (!columns.includes(column)) return;

    const rows = db
      .prepare(`SELECT rowid AS __rowid, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`)
      .all();
    const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);

    for (const row of rows) {
      const value = Number(row.value);
      if (!Number.isFinite(value) || value < 1000000000000 || value % 1000 !== 0) continue;

      const offsetMs = -new Date(value).getTimezoneOffset() * 60 * 1000;
      if (offsetMs === 0) continue;
      update.run(value + offsetMs, row.__rowid);
    }
  });

  for (const [table, columns] of Object.entries(columnsByTable)) {
    for (const column of columns) {
      updateColumn(table, column);
    }
  }

  setMeta(migrationKey, 'done');
}

function restoreRetryablePostsPreviouslyMarkedCompleted() {
  const rows = db.prepare(`
    SELECT p.id, p.url
    FROM posts p
    WHERE p.analysis_status = 'completed'
      AND EXISTS (
        SELECT 1
        FROM post_ai_analyses a
        WHERE a.post_id = p.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM post_ai_analyses a
        WHERE a.post_id = p.id
          AND a.status = 'success'
      )
  `).all();
  if (rows.length === 0) return;

  const restore = db.transaction((items) => {
    const updatePost = db.prepare(`
      UPDATE posts
      SET analysis_status = 'failed_retryable', is_valuable = 0
      WHERE id = ?
    `);
    const updateUrl = db.prepare(`
      UPDATE seen_urls
      SET status = 'observing',
        processed_at = NULL,
        last_error = '全部 AI 接口分析失败，等待重试'
      WHERE url = ?
    `);
    for (const row of items) {
      updatePost.run(row.id);
      updateUrl.run(row.url);
    }
  });
  restore(rows);
}

const timestampTableDefinitions = {
  crawl_sites: {
    timestampColumns: ['created_at', 'updated_at', 'deleted_at'],
    createSql: `
      CREATE TABLE crawl_sites (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        domain_key TEXT NOT NULL,
        base_url TEXT DEFAULT '',
        is_active INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      )
    `,
  },
  sources: {
    timestampColumns: ['last_crawled_at', 'last_discovered_at', 'last_analyzed_at', 'deleted_at', 'created_at'],
    createSql: `
      CREATE TABLE sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id INTEGER,
        name TEXT NOT NULL,
        url TEXT NOT NULL UNIQUE,
        is_active INTEGER DEFAULT 1,
        hit_rate REAL DEFAULT 0.0,
        max_pages INTEGER DEFAULT 3,
        discover_page_limit INTEGER DEFAULT 1,
        observation_delay_hours REAL DEFAULT 24,
        source_type TEXT DEFAULT 'auto',
        last_crawled_at INTEGER,
        last_discovered_at INTEGER,
        last_analyzed_at INTEGER,
        deleted_at INTEGER,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000),
        FOREIGN KEY (site_id) REFERENCES crawl_sites(id)
      )
    `,
  },
  crawl_pages: {
    timestampColumns: ['created_at', 'updated_at', 'deleted_at'],
    createSql: `
      CREATE TABLE crawl_pages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        is_active INTEGER DEFAULT 1,
        is_primary INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        FOREIGN KEY (source_id) REFERENCES sources(id)
      )
    `,
  },
  url_rules: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE url_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER NOT NULL,
        rule_type TEXT NOT NULL,
        match_type TEXT NOT NULL,
        pattern TEXT NOT NULL,
        description TEXT,
        is_active INTEGER DEFAULT 1,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000),
        FOREIGN KEY (source_id) REFERENCES sources(id)
      )
    `,
  },
  url_replace_rules: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE url_replace_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER NOT NULL,
        pattern TEXT NOT NULL,
        replacement TEXT DEFAULT '',
        description TEXT,
        is_active INTEGER DEFAULT 1,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000),
        FOREIGN KEY (source_id) REFERENCES sources(id)
      )
    `,
  },
  content_clean_rules: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE content_clean_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER NOT NULL,
        rule_type TEXT NOT NULL,
        pattern TEXT NOT NULL,
        description TEXT,
        is_active INTEGER DEFAULT 1,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000),
        FOREIGN KEY (source_id) REFERENCES sources(id)
      )
    `,
  },
  seen_urls: {
    timestampColumns: ['seen_at', 'discovered_at', 'processed_at'],
    createSql: `
      CREATE TABLE seen_urls (
        url TEXT PRIMARY KEY,
        source_id INTEGER,
        page_id INTEGER,
        seen_at INTEGER DEFAULT (unixepoch('now') * 1000),
        status TEXT DEFAULT 'processed',
        discovered_at INTEGER DEFAULT (unixepoch('now') * 1000),
        post_id INTEGER,
        last_error TEXT,
        processed_at INTEGER,
        analyze_attempts INTEGER DEFAULT 0,
        clean_empty_attempts INTEGER DEFAULT 0,
        terminal_reason TEXT
      )
    `,
  },
  posts: {
    timestampColumns: ['crawled_at'],
    createSql: `
      CREATE TABLE posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER,
        url TEXT NOT NULL UNIQUE,
        title TEXT,
        is_valuable INTEGER DEFAULT 0,
        analysis_status TEXT DEFAULT 'legacy',
        crawled_at INTEGER DEFAULT (unixepoch('now') * 1000),
        FOREIGN KEY (source_id) REFERENCES sources(id)
      )
    `,
  },
  opportunities: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE opportunities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT,
        origin_type TEXT DEFAULT 'system',
        source_type TEXT,
        opportunity_type TEXT,
        target_user TEXT,
        pain_point TEXT,
        solution TEXT,
        existing_alternatives TEXT,
        where_to_find TEXT,
        why_now TEXT,
        evidence TEXT,
        business_model TEXT,
        traffic_channel TEXT,
        required_skills TEXT,
        required_capital TEXT,
        market_stage TEXT,
        china_advantage TEXT,
        solo_score INTEGER,
        sales_dependency INTEGER,
        automation_potential INTEGER,
        asset_potential INTEGER,
        competition_risk INTEGER,
        speed_to_money INTEGER,
        overall_score REAL,
        risk_points TEXT,
        next_validation_steps TEXT,
        manual_notes TEXT,
        ai_endpoint_index INTEGER,
        ai_base_url_host TEXT,
        ai_provider TEXT,
        ai_model TEXT,
        ai_thinking_type TEXT,
        rejection_reason TEXT,
        label TEXT DEFAULT 'pending',
        created_at INTEGER DEFAULT (unixepoch('now') * 1000)
      )
    `,
  },
  post_opportunities: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE post_opportunities (
        post_id INTEGER NOT NULL,
        opportunity_id INTEGER NOT NULL,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000),
        PRIMARY KEY (post_id, opportunity_id),
        FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
        FOREIGN KEY (opportunity_id) REFERENCES opportunities(id) ON DELETE CASCADE
      )
    `,
  },
  post_ai_analyses: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE post_ai_analyses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        post_id INTEGER NOT NULL,
        endpoint_id TEXT NOT NULL,
        ai_endpoint_index INTEGER,
        ai_base_url_host TEXT,
        ai_provider TEXT,
        ai_model TEXT,
        ai_thinking_type TEXT,
        status TEXT NOT NULL,
        is_valuable INTEGER,
        error_message TEXT,
        duration_ms INTEGER,
        opportunity_count INTEGER,
        hard_rejected_count INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000),
        UNIQUE(post_id, endpoint_id),
        FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
      )
    `,
  },
  post_ai_opportunity_results: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE post_ai_opportunity_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        analysis_id INTEGER NOT NULL,
        post_id INTEGER NOT NULL,
        endpoint_id TEXT NOT NULL,
        opportunity_id INTEGER,
        result_status TEXT NOT NULL,
        direction_json TEXT NOT NULL,
        matched_keywords TEXT,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000),
        FOREIGN KEY (analysis_id) REFERENCES post_ai_analyses(id) ON DELETE CASCADE,
        FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
        FOREIGN KEY (opportunity_id) REFERENCES opportunities(id) ON DELETE SET NULL
      )
    `,
  },
  opportunity_vectors: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE opportunity_vectors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        opportunity_id INTEGER NOT NULL UNIQUE,
        vector TEXT NOT NULL,
        model TEXT DEFAULT 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
        created_at INTEGER DEFAULT (unixepoch('now') * 1000),
        FOREIGN KEY (opportunity_id) REFERENCES opportunities(id) ON DELETE CASCADE
      )
    `,
  },
  hard_reject_rules: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE hard_reject_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        keyword TEXT NOT NULL,
        description TEXT,
        is_active INTEGER DEFAULT 1,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000)
      )
    `,
  },
      ai_request_logs: {
    timestampColumns: ['created_at'],
    createSql: `
      -- 记录“每一次”AI请求的路由与结果（含失败），用于后续评估哪套模型组合质量更好。
      -- 字段语义：
      -- is_valuable: 1=有价值，0=无价值，NULL=失败/无有效analysis
      -- status: success/ai_error/timeout/empty_response/parse_error/format_error/config_error/unknown
      -- duration_ms: 从发起 AI 请求到得到最终状态的耗时（毫秒）
      -- opportunity_count: 本次分析产出的机会方向数（无价值通常为0）
      -- request_type: analysis=正式帖子分析，test=设置页 endpoint 检测
      CREATE TABLE ai_request_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER,
        post_id INTEGER,
        endpoint_id TEXT,
        analysis_id INTEGER,
        post_url TEXT,
        post_title TEXT,
        ai_endpoint_index INTEGER,
        ai_base_url_host TEXT,
        ai_provider TEXT,
        ai_model TEXT,
        ai_thinking_type TEXT,
        request_type TEXT,
        is_valuable INTEGER,
        error_message TEXT,
        status TEXT,
        duration_ms INTEGER,
        opportunity_count INTEGER,
        created_at INTEGER DEFAULT (unixepoch('now') * 1000)
      )
    `,
  },
  radar_projects: {
    timestampColumns: ['created_at', 'updated_at', 'deleted_at'],
    createSql: `
      CREATE TABLE radar_projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        object_type TEXT DEFAULT 'item',
        is_active INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      )
    `,
  },
  radar_sources: {
    timestampColumns: ['created_at', 'updated_at', 'deleted_at'],
    createSql: `
      CREATE TABLE radar_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        base_url TEXT DEFAULT '',
        source_type TEXT DEFAULT 'website',
        is_active INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        FOREIGN KEY (project_id) REFERENCES radar_projects(id)
      )
    `,
  },
  radar_pages: {
    timestampColumns: ['created_at', 'updated_at', 'deleted_at'],
    createSql: `
      CREATE TABLE radar_pages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        source_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        page_type TEXT DEFAULT 'list',
        pagination_enabled INTEGER DEFAULT 0,
        url_template TEXT DEFAULT '',
        page_start INTEGER DEFAULT 1,
        page_limit INTEGER DEFAULT 5,
        is_active INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        FOREIGN KEY (project_id) REFERENCES radar_projects(id),
        FOREIGN KEY (source_id) REFERENCES radar_sources(id)
      )
    `,
  },
  radar_extract_rules: {
    timestampColumns: ['created_at', 'updated_at'],
    createSql: `
      CREATE TABLE radar_extract_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        page_id INTEGER NOT NULL,
        selector_type TEXT DEFAULT 'css',
        selector_text TEXT DEFAULT '',
        item_selector TEXT DEFAULT '',
        name_selector TEXT DEFAULT '',
        link_selector TEXT DEFAULT '',
        attr_name TEXT DEFAULT '',
        is_active INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (project_id) REFERENCES radar_projects(id),
        FOREIGN KEY (page_id) REFERENCES radar_pages(id)
      )
    `,
  },
  radar_runs: {
    timestampColumns: ['started_at', 'finished_at'],
    createSql: `
      CREATE TABLE radar_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT DEFAULT 'running',
        total_pages INTEGER DEFAULT 0,
        total_raw_items INTEGER DEFAULT 0,
        new_raw_items INTEGER DEFAULT 0,
        error_message TEXT DEFAULT '',
        FOREIGN KEY (project_id) REFERENCES radar_projects(id)
      )
    `,
  },
  radar_raw_items: {
    timestampColumns: ['first_seen_at', 'last_seen_at', 'reviewed_at'],
    createSql: `
      CREATE TABLE radar_raw_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        source_id INTEGER NOT NULL,
        page_id INTEGER NOT NULL,
        run_id INTEGER,
        raw_name TEXT NOT NULL,
        raw_url TEXT DEFAULT '',
        normalized_url TEXT DEFAULT '',
        normalized_raw_name TEXT DEFAULT '',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        seen_count INTEGER DEFAULT 1,
        entity_id INTEGER,
        review_status TEXT DEFAULT 'unread',
        reviewed_at INTEGER,
        review_note TEXT,
        FOREIGN KEY (project_id) REFERENCES radar_projects(id),
        FOREIGN KEY (source_id) REFERENCES radar_sources(id),
        FOREIGN KEY (page_id) REFERENCES radar_pages(id),
        FOREIGN KEY (run_id) REFERENCES radar_runs(id),
        FOREIGN KEY (entity_id) REFERENCES radar_entities(id)
      )
    `,
  },
  radar_entities: {
    timestampColumns: ['created_at', 'updated_at', 'deleted_at'],
    createSql: `
      CREATE TABLE radar_entities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        unique_name TEXT NOT NULL,
        entity_type TEXT DEFAULT 'item',
        note TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        FOREIGN KEY (project_id) REFERENCES radar_projects(id)
      )
    `,
  },
  radar_entity_aliases: {
    timestampColumns: ['created_at'],
    createSql: `
      CREATE TABLE radar_entity_aliases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        entity_id INTEGER NOT NULL,
        raw_name TEXT NOT NULL,
        normalized_raw_name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (project_id) REFERENCES radar_projects(id),
        FOREIGN KEY (entity_id) REFERENCES radar_entities(id)
      )
    `,
  },
  radar_observations: {
    timestampColumns: ['first_seen_at', 'last_seen_at'],
    createSql: `
      CREATE TABLE radar_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        entity_id INTEGER NOT NULL,
        source_id INTEGER NOT NULL,
        page_id INTEGER NOT NULL,
        raw_item_id INTEGER,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        seen_count INTEGER DEFAULT 1,
        FOREIGN KEY (project_id) REFERENCES radar_projects(id),
        FOREIGN KEY (entity_id) REFERENCES radar_entities(id),
        FOREIGN KEY (source_id) REFERENCES radar_sources(id),
        FOREIGN KEY (page_id) REFERENCES radar_pages(id),
        FOREIGN KEY (raw_item_id) REFERENCES radar_raw_items(id)
      )
    `,
  },
};

function quoteIdentifier(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function extractDomainKey(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return String(parsed.hostname || '').trim().toLowerCase();
  } catch (err) {
    return '';
  }
}

function buildSiteNameFromSource(source = {}) {
  const domainKey = extractDomainKey(source.url);
  if (domainKey) return domainKey;
  return String(source.name || '未命名网站').trim() || '未命名网站';
}

function buildSiteBaseUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return `${parsed.protocol}//${parsed.host}`;
  } catch (err) {
    return '';
  }
}

function isUniqueConstraintError(err, tableName = '', columnName = '') {
  const message = String(err?.message || '');
  if (!message.includes('UNIQUE constraint failed')) return false;
  if (!tableName) return true;
  if (!columnName) return message.includes(`${tableName}.`);
  return message.includes(`${tableName}.${columnName}`);
}

function selectPreferredPrimaryPage(sourceId, includeInactiveFallback = true) {
  const enabledPrimary = db.prepare(`
    SELECT *
    FROM crawl_pages
    WHERE source_id = ?
      AND deleted_at IS NULL
      AND is_active != 0
      AND is_primary = 1
    ORDER BY updated_at DESC, id ASC
    LIMIT 1
  `).get(sourceId);
  if (enabledPrimary) return enabledPrimary;

  const enabledAny = db.prepare(`
    SELECT *
    FROM crawl_pages
    WHERE source_id = ?
      AND deleted_at IS NULL
      AND is_active != 0
    ORDER BY is_primary DESC, created_at ASC, id ASC
    LIMIT 1
  `).get(sourceId);
  if (enabledAny) return enabledAny;

  if (!includeInactiveFallback) return null;
  return db.prepare(`
    SELECT *
    FROM crawl_pages
    WHERE source_id = ?
      AND deleted_at IS NULL
    ORDER BY is_primary DESC, created_at ASC, id ASC
    LIMIT 1
  `).get(sourceId);
}

function tableNeedsTimestampRebuild(table, timestampColumns) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!exists) return false;

  const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all();
  for (const column of timestampColumns) {
    const info = columns.find((item) => item.name === column);
    if (!info) continue;
    if (String(info.type || '').toUpperCase() !== 'INTEGER') return true;
    const badValue = db
      .prepare(`
        SELECT 1
        FROM ${quoteIdentifier(table)}
        WHERE ${quoteIdentifier(column)} IS NOT NULL
          AND typeof(${quoteIdentifier(column)}) NOT IN ('integer', 'real')
        LIMIT 1
      `)
      .get();
    if (badValue) return true;
  }

  return false;
}

function rebuildTimestampTable(table, definition) {
  const oldColumns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all().map((column) => column.name);
  if (oldColumns.length === 0) return;

  const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all();
  const newTable = `${table}_timestamp_new`;

  db.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(newTable)}`);
  db.exec(definition.createSql.replace(new RegExp(`CREATE TABLE\\s+${table}\\b`, 'i'), `CREATE TABLE ${quoteIdentifier(newTable)}`));

  const newColumns = db.prepare(`PRAGMA table_info(${quoteIdentifier(newTable)})`).all().map((column) => column.name);
  const insertColumns = newColumns.filter((column) => oldColumns.includes(column));
  if (insertColumns.length > 0) {
    const insert = db.prepare(`
      INSERT INTO ${quoteIdentifier(newTable)}
        (${insertColumns.map(quoteIdentifier).join(', ')})
      VALUES
        (${insertColumns.map((column) => `@${column}`).join(', ')})
    `);

    for (const row of rows) {
      const normalized = {};
      for (const column of insertColumns) {
        normalized[column] = definition.timestampColumns.includes(column)
          ? toTimestamp(row[column])
          : row[column];
      }
      insert.run(normalized);
    }
  }

  db.exec(`DROP TABLE ${quoteIdentifier(table)}`);
  db.exec(`ALTER TABLE ${quoteIdentifier(newTable)} RENAME TO ${quoteIdentifier(table)}`);

  const idColumn = newColumns.includes('id') ? 'id' : null;
  if (idColumn) {
    const maxId = db.prepare(`SELECT MAX(id) AS max_id FROM ${quoteIdentifier(table)}`).get().max_id;
    if (maxId !== null && maxId !== undefined) {
      db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(table);
      db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, maxId);
    }
  }
}

function normalizeTimestampSchemas() {
  db.pragma('foreign_keys = OFF');
  const rebuild = db.transaction(() => {
    for (const [table, definition] of Object.entries(timestampTableDefinitions)) {
      if (tableNeedsTimestampRebuild(table, definition.timestampColumns)) {
        rebuildTimestampTable(table, definition);
      }
    }
  });

  try {
    rebuild();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function experimentTableSql(table) {
  return `CREATE TABLE IF NOT EXISTS ${table} (
    opportunity_id INTEGER PRIMARY KEY REFERENCES opportunities(id) ON DELETE CASCADE,
    plan TEXT NOT NULL, started_at INTEGER NOT NULL, due_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active', 'passed', 'stopped', 'expired')),
    closed_at INTEGER
  )`;
}

function migrateExperimentStatuses() {
  db.transaction(() => {
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'opportunity_experiments'").get();
    if (sql.includes("'expired'")) return;
    db.exec(`
      ${experimentTableSql('opportunity_experiments_next')};
      INSERT INTO opportunity_experiments_next (opportunity_id, plan, started_at, due_at, status, closed_at)
        SELECT opportunity_id, plan, started_at, due_at, status, closed_at FROM opportunity_experiments;
      DROP TABLE opportunity_experiments;
      ALTER TABLE opportunity_experiments_next RENAME TO opportunity_experiments;
    `);
  }).immediate();
}

let businessStore;

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS crawl_sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      domain_key TEXT NOT NULL,
      base_url TEXT DEFAULT '',
      is_active INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER,
      name TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      is_active INTEGER DEFAULT 1,
      hit_rate REAL DEFAULT 0.0,
      max_pages INTEGER DEFAULT 3,
      discover_page_limit INTEGER DEFAULT 1,
      observation_delay_hours REAL DEFAULT 24,
      source_type TEXT DEFAULT 'auto',
      last_crawled_at INTEGER,
      last_discovered_at INTEGER,
      last_analyzed_at INTEGER,
      deleted_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000),
      FOREIGN KEY (site_id) REFERENCES crawl_sites(id)
    );

    CREATE TABLE IF NOT EXISTS crawl_pages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      is_active INTEGER DEFAULT 1,
      is_primary INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      FOREIGN KEY (source_id) REFERENCES sources(id)
    );

    CREATE TABLE IF NOT EXISTS url_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      rule_type TEXT NOT NULL,
      match_type TEXT NOT NULL,
      pattern TEXT NOT NULL,
      description TEXT,
      is_active INTEGER DEFAULT 1,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000),
      FOREIGN KEY (source_id) REFERENCES sources(id)
    );

    CREATE TABLE IF NOT EXISTS url_replace_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      pattern TEXT NOT NULL,
      replacement TEXT DEFAULT '',
      description TEXT,
      is_active INTEGER DEFAULT 1,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000),
      FOREIGN KEY (source_id) REFERENCES sources(id)
    );

    CREATE TABLE IF NOT EXISTS content_clean_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      rule_type TEXT NOT NULL,
      pattern TEXT NOT NULL,
      description TEXT,
      is_active INTEGER DEFAULT 1,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000),
      FOREIGN KEY (source_id) REFERENCES sources(id)
    );

    CREATE TABLE IF NOT EXISTS seen_urls (
      url TEXT PRIMARY KEY,
      source_id INTEGER,
      page_id INTEGER,
      seen_at INTEGER DEFAULT (unixepoch('now') * 1000),
      status TEXT DEFAULT 'processed',
      discovered_at INTEGER DEFAULT (unixepoch('now') * 1000),
      post_id INTEGER,
      last_error TEXT,
      processed_at INTEGER,
      analyze_attempts INTEGER DEFAULT 0,
      clean_empty_attempts INTEGER DEFAULT 0,
      terminal_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER,
      url TEXT NOT NULL UNIQUE,
      title TEXT,
      is_valuable INTEGER DEFAULT 0,
      analysis_status TEXT DEFAULT 'legacy',
      crawled_at INTEGER DEFAULT (unixepoch('now') * 1000),
      FOREIGN KEY (source_id) REFERENCES sources(id)
    );

    CREATE TABLE IF NOT EXISTS opportunities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      origin_type TEXT DEFAULT 'system',
      source_type TEXT,
      opportunity_type TEXT,
      target_user TEXT,
      pain_point TEXT,
      solution TEXT,
      existing_alternatives TEXT,
      where_to_find TEXT,
      why_now TEXT,
      evidence TEXT,
      business_model TEXT,
      traffic_channel TEXT,
      required_skills TEXT,
      required_capital TEXT,
      market_stage TEXT,
      china_advantage TEXT,
      solo_score INTEGER,
      sales_dependency INTEGER,
      automation_potential INTEGER,
      asset_potential INTEGER,
      competition_risk INTEGER,
      speed_to_money INTEGER,
      overall_score REAL,
      risk_points TEXT,
      next_validation_steps TEXT,
      manual_notes TEXT,
      ai_endpoint_index INTEGER,
      ai_base_url_host TEXT,
      ai_provider TEXT,
      ai_model TEXT,
      ai_thinking_type TEXT,
      rejection_reason TEXT,
      label TEXT DEFAULT 'pending',
      created_at INTEGER DEFAULT (unixepoch('now') * 1000)
    );

    CREATE TABLE IF NOT EXISTS opportunity_validation_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, opportunity_id INTEGER NOT NULL, note TEXT NOT NULL, outcome TEXT DEFAULT '', created_at INTEGER DEFAULT (unixepoch('now') * 1000), FOREIGN KEY (opportunity_id) REFERENCES opportunities(id) ON DELETE CASCADE);
    ${experimentTableSql('opportunity_experiments')};

    CREATE TABLE IF NOT EXISTS post_opportunities (
      post_id INTEGER NOT NULL,
      opportunity_id INTEGER NOT NULL,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000),
      PRIMARY KEY (post_id, opportunity_id),
      FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
      FOREIGN KEY (opportunity_id) REFERENCES opportunities(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS post_digests (
      post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      summary TEXT NOT NULL,
      quote TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unread' CHECK(status IN ('unread', 'read', 'favorite')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_post_digests_status_created ON post_digests(status, created_at DESC, post_id DESC);

    CREATE TABLE IF NOT EXISTS post_ai_analyses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL,
      endpoint_id TEXT NOT NULL,
      ai_endpoint_index INTEGER,
      ai_base_url_host TEXT,
      ai_provider TEXT,
      ai_model TEXT,
      ai_thinking_type TEXT,
      status TEXT NOT NULL,
      is_valuable INTEGER,
      error_message TEXT,
      duration_ms INTEGER,
      opportunity_count INTEGER,
      hard_rejected_count INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000),
      UNIQUE(post_id, endpoint_id),
      FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS post_ai_opportunity_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      analysis_id INTEGER NOT NULL,
      post_id INTEGER NOT NULL,
      endpoint_id TEXT NOT NULL,
      opportunity_id INTEGER,
      result_status TEXT NOT NULL,
      direction_json TEXT NOT NULL,
      matched_keywords TEXT,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000),
      FOREIGN KEY (analysis_id) REFERENCES post_ai_analyses(id) ON DELETE CASCADE,
      FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
      FOREIGN KEY (opportunity_id) REFERENCES opportunities(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS opportunity_vectors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      opportunity_id INTEGER NOT NULL UNIQUE,
      vector TEXT NOT NULL,
      model TEXT DEFAULT 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
      created_at INTEGER DEFAULT (unixepoch('now') * 1000),
      FOREIGN KEY (opportunity_id) REFERENCES opportunities(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS opportunity_blacklist (
      opportunity_id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      blocked_at INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      hit_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at INTEGER,
      signal_vectors TEXT NOT NULL,
      opportunity_vector TEXT,
      task_vector_v1 TEXT
    );

    CREATE TABLE IF NOT EXISTS opportunity_blacklist_hits (
      id INTEGER PRIMARY KEY,
      opportunity_id INTEGER NOT NULL REFERENCES opportunity_blacklist(opportunity_id) ON DELETE CASCADE,
      post_id INTEGER NOT NULL,
      post_title TEXT NOT NULL,
      post_url TEXT NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('before_brief', 'after_brief')),
      similarity REAL NOT NULL,
      hit_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_blacklist_hits_entry ON opportunity_blacklist_hits(opportunity_id, id DESC);

    CREATE TABLE IF NOT EXISTS hard_reject_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      keyword TEXT NOT NULL,
      description TEXT,
      is_active INTEGER DEFAULT 1,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000)
    );

    CREATE TABLE IF NOT EXISTS ai_request_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER,
      post_id INTEGER,
      endpoint_id TEXT,
      analysis_id INTEGER,
      post_url TEXT,
      post_title TEXT,
      ai_endpoint_index INTEGER,
      ai_base_url_host TEXT,
      ai_provider TEXT,
      ai_model TEXT,
      ai_thinking_type TEXT,
      request_type TEXT,
      is_valuable INTEGER,
      error_message TEXT,
      status TEXT,
      duration_ms INTEGER,
      opportunity_count INTEGER,
      created_at INTEGER DEFAULT (unixepoch('now') * 1000)
    );

    CREATE TABLE IF NOT EXISTS radar_projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      object_type TEXT DEFAULT 'item',
      is_active INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS radar_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      base_url TEXT DEFAULT '',
      source_type TEXT DEFAULT 'website',
      is_active INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      FOREIGN KEY (project_id) REFERENCES radar_projects(id)
    );

    CREATE TABLE IF NOT EXISTS radar_pages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      source_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      page_type TEXT DEFAULT 'list',
      pagination_enabled INTEGER DEFAULT 0,
      url_template TEXT DEFAULT '',
      page_start INTEGER DEFAULT 1,
      page_limit INTEGER DEFAULT 5,
      is_active INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      FOREIGN KEY (project_id) REFERENCES radar_projects(id),
      FOREIGN KEY (source_id) REFERENCES radar_sources(id)
    );

    CREATE TABLE IF NOT EXISTS radar_extract_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      page_id INTEGER NOT NULL,
      selector_type TEXT DEFAULT 'css',
      selector_text TEXT DEFAULT '',
      item_selector TEXT DEFAULT '',
      name_selector TEXT DEFAULT '',
      link_selector TEXT DEFAULT '',
      attr_name TEXT DEFAULT '',
      is_active INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES radar_projects(id),
      FOREIGN KEY (page_id) REFERENCES radar_pages(id)
    );

    CREATE TABLE IF NOT EXISTS radar_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT DEFAULT 'running',
      total_pages INTEGER DEFAULT 0,
      total_raw_items INTEGER DEFAULT 0,
      new_raw_items INTEGER DEFAULT 0,
      error_message TEXT DEFAULT '',
      FOREIGN KEY (project_id) REFERENCES radar_projects(id)
    );

    CREATE TABLE IF NOT EXISTS radar_entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      unique_name TEXT NOT NULL,
      entity_type TEXT DEFAULT 'item',
      note TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      FOREIGN KEY (project_id) REFERENCES radar_projects(id)
    );

    CREATE TABLE IF NOT EXISTS radar_raw_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      source_id INTEGER NOT NULL,
      page_id INTEGER NOT NULL,
      run_id INTEGER,
      raw_name TEXT NOT NULL,
      raw_url TEXT DEFAULT '',
      normalized_url TEXT DEFAULT '',
      normalized_raw_name TEXT DEFAULT '',
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      seen_count INTEGER DEFAULT 1,
      entity_id INTEGER,
      review_status TEXT DEFAULT 'unread',
      reviewed_at INTEGER,
      review_note TEXT,
      FOREIGN KEY (project_id) REFERENCES radar_projects(id),
      FOREIGN KEY (source_id) REFERENCES radar_sources(id),
      FOREIGN KEY (page_id) REFERENCES radar_pages(id),
      FOREIGN KEY (run_id) REFERENCES radar_runs(id),
      FOREIGN KEY (entity_id) REFERENCES radar_entities(id)
    );

    CREATE TABLE IF NOT EXISTS radar_entity_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      entity_id INTEGER NOT NULL,
      raw_name TEXT NOT NULL,
      normalized_raw_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES radar_projects(id),
      FOREIGN KEY (entity_id) REFERENCES radar_entities(id)
    );

    CREATE TABLE IF NOT EXISTS radar_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      entity_id INTEGER NOT NULL,
      source_id INTEGER NOT NULL,
      page_id INTEGER NOT NULL,
      raw_item_id INTEGER,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      seen_count INTEGER DEFAULT 1,
      FOREIGN KEY (project_id) REFERENCES radar_projects(id),
      FOREIGN KEY (entity_id) REFERENCES radar_entities(id),
      FOREIGN KEY (source_id) REFERENCES radar_sources(id),
      FOREIGN KEY (page_id) REFERENCES radar_pages(id),
      FOREIGN KEY (raw_item_id) REFERENCES radar_raw_items(id)
    );
  `);

  migrateExperimentStatuses();
  db.exec(`
    CREATE TABLE IF NOT EXISTS signal_extraction_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, finished_at INTEGER, failed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS post_signal_extractions (
      post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE, model TEXT NOT NULL, discarded INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS post_signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL REFERENCES post_signal_extractions(post_id) ON DELETE CASCADE,
      type TEXT NOT NULL, role TEXT NOT NULL, task TEXT NOT NULL, quote TEXT NOT NULL, alternative TEXT NOT NULL, vector TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_post_signals_post ON post_signals(post_id);
    CREATE TABLE IF NOT EXISTS signal_reference_vectors (
      signal_id INTEGER PRIMARY KEY REFERENCES post_signals(id) ON DELETE CASCADE, vector TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS signal_clusters (
      week INTEGER NOT NULL, anchor INTEGER NOT NULL REFERENCES post_signals(id) ON DELETE CASCADE,
      snapshot TEXT NOT NULL, review TEXT, reviewed_at INTEGER, result TEXT,
      opportunity_id INTEGER REFERENCES opportunities(id) ON DELETE SET NULL, PRIMARY KEY(week, anchor)
    );
    CREATE TABLE IF NOT EXISTS opportunity_signals (
      opportunity_id INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
      signal_id INTEGER NOT NULL REFERENCES post_signals(id) ON DELETE CASCADE, PRIMARY KEY(opportunity_id, signal_id)
    );
  `);
  if (!db.pragma('table_info(opportunity_blacklist)').some(({ name }) => name === 'task_vector_v1')) {
    db.exec('ALTER TABLE opportunity_blacklist ADD COLUMN task_vector_v1 TEXT');
  }
  if (!db.pragma('table_info(post_signal_extractions)').some(({ name }) => name === 'run_id')) {
    db.exec('ALTER TABLE post_signal_extractions ADD COLUMN run_id INTEGER REFERENCES signal_extraction_runs(id) ON DELETE SET NULL');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_post_signal_extractions_run ON post_signal_extractions(run_id)');
  const signalColumns = new Set(db.pragma('table_info(post_signals)').map(({ name }) => name));
  for (const [name, definition] of [['side', "TEXT NOT NULL DEFAULT 'buyer'"], ['severity', 'INTEGER NOT NULL DEFAULT 0'], ['tried', "TEXT NOT NULL DEFAULT ''"]]) {
    if (!signalColumns.has(name)) db.exec(`ALTER TABLE post_signals ADD COLUMN ${name} ${definition}`);
  }
  db.exec('DROP TABLE IF EXISTS rejected_patterns');

  require('./sourceAnalysis').migrateSourceAnalysis(db);
  businessStore = createBusinessStore(db);
  const sourceColumns = db.prepare('PRAGMA table_info(sources)').all().map((column) => column.name);
  if (!sourceColumns.includes('is_active')) {
    db.exec('ALTER TABLE sources ADD COLUMN is_active INTEGER DEFAULT 1');
  }
  if (!sourceColumns.includes('hit_rate')) {
    db.exec('ALTER TABLE sources ADD COLUMN hit_rate REAL DEFAULT 0.0');
  }
  if (!sourceColumns.includes('max_pages')) {
    db.exec('ALTER TABLE sources ADD COLUMN max_pages INTEGER DEFAULT 3');
  }
  if (!sourceColumns.includes('discover_page_limit')) {
    db.exec('ALTER TABLE sources ADD COLUMN discover_page_limit INTEGER DEFAULT 1');
  }
  if (!sourceColumns.includes('observation_delay_hours')) {
    db.exec('ALTER TABLE sources ADD COLUMN observation_delay_hours REAL DEFAULT 24');
  }
  if (!sourceColumns.includes('source_type')) {
    db.exec("ALTER TABLE sources ADD COLUMN source_type TEXT DEFAULT 'auto'");
  }
  if (!sourceColumns.includes('last_crawled_at')) {
    db.exec('ALTER TABLE sources ADD COLUMN last_crawled_at INTEGER');
  }
  if (!sourceColumns.includes('last_discovered_at')) {
    db.exec('ALTER TABLE sources ADD COLUMN last_discovered_at INTEGER');
  }
  if (!sourceColumns.includes('last_analyzed_at')) {
    db.exec('ALTER TABLE sources ADD COLUMN last_analyzed_at INTEGER');
  }
  if (!sourceColumns.includes('deleted_at')) {
    db.exec('ALTER TABLE sources ADD COLUMN deleted_at INTEGER');
  }
  if (!sourceColumns.includes('created_at')) {
    db.exec('ALTER TABLE sources ADD COLUMN created_at INTEGER');
  }

  if (tableExists('seen_urls')) {
    const seenUrlColumns = db.prepare('PRAGMA table_info(seen_urls)').all().map((column) => column.name);
    const seenUrlMigrations = [
      ['status', "TEXT DEFAULT 'processed'"],
      ['discovered_at', 'INTEGER'],
      ['post_id', 'INTEGER'],
      ['last_error', 'TEXT'],
      ['processed_at', 'INTEGER'],
      ['analyze_attempts', 'INTEGER DEFAULT 0'],
      ['clean_empty_attempts', 'INTEGER DEFAULT 0'],
      ['terminal_reason', 'TEXT'],
    ];

    for (const [column, definition] of seenUrlMigrations) {
      if (!seenUrlColumns.includes(column)) {
        db.exec(`ALTER TABLE seen_urls ADD COLUMN ${column} ${definition}`);
      }
    }

    db.exec(`
      UPDATE seen_urls
      SET
        status = COALESCE(NULLIF(status, ''), 'processed'),
        discovered_at = COALESCE(discovered_at, seen_at, unixepoch('now') * 1000),
        processed_at = CASE
          WHEN COALESCE(NULLIF(status, ''), 'processed') = 'processed'
          THEN COALESCE(processed_at, seen_at, unixepoch('now') * 1000)
          ELSE processed_at
        END,
        analyze_attempts = COALESCE(analyze_attempts, 0),
        clean_empty_attempts = COALESCE(clean_empty_attempts, 0)
    `);

    if (tableExists('posts')) {
      db.exec(`
        UPDATE seen_urls
        SET post_id = (
          SELECT p.id
          FROM posts p
          WHERE p.url = seen_urls.url
          LIMIT 1
        )
        WHERE post_id IS NULL
          AND EXISTS (
            SELECT 1
            FROM posts p
            WHERE p.url = seen_urls.url
          )
      `);
    }
  }

  if (tableExists('seen_urls') && tableExists('posts')) {
    db.exec(`
      INSERT OR IGNORE INTO seen_urls
        (url, source_id, seen_at, status, discovered_at, post_id, processed_at, analyze_attempts, clean_empty_attempts)
      SELECT
        url,
        source_id,
        COALESCE(crawled_at, unixepoch('now') * 1000),
        'processed',
        COALESCE(crawled_at, unixepoch('now') * 1000),
        id,
        COALESCE(crawled_at, unixepoch('now') * 1000),
        0,
        0
      FROM posts
    `);
  }

  if (tableExists('seen_urls')) {
    db.exec(`
      UPDATE sources
      SET last_discovered_at = (
        SELECT MAX(su.discovered_at)
        FROM seen_urls su
        WHERE su.source_id = sources.id
      )
      WHERE last_discovered_at IS NULL
    `);
  }

  if (tableExists('posts')) {
    db.exec(`
      UPDATE sources
      SET last_analyzed_at = COALESCE(
        last_analyzed_at,
        last_crawled_at,
        (
          SELECT MAX(p.crawled_at)
          FROM posts p
          WHERE p.source_id = sources.id
        )
      )
      WHERE last_analyzed_at IS NULL
    `);
  }

  const hasObservedUrls = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observed_urls'")
    .get();

  if (hasObservedUrls) {
    const observedRows = db.prepare('SELECT * FROM observed_urls').all();
    const insertSeenUrl = db.prepare(`
      INSERT OR IGNORE INTO seen_urls
        (url, source_id, seen_at, status, discovered_at, post_id, last_error, processed_at, analyze_attempts, clean_empty_attempts, terminal_reason)
      VALUES
        (@url, @source_id, @seen_at, @status, @discovered_at, @post_id, @last_error, @processed_at, @analyze_attempts, @clean_empty_attempts, @terminal_reason)
    `);
    const updateSeenUrl = db.prepare(`
      UPDATE seen_urls
      SET
        source_id = COALESCE(source_id, @source_id),
        status = CASE
          WHEN status = 'processed' THEN status
          ELSE @status
        END,
        discovered_at = COALESCE(discovered_at, @discovered_at),
        post_id = COALESCE(post_id, @post_id),
        last_error = COALESCE(last_error, @last_error),
        processed_at = COALESCE(processed_at, @processed_at)
      WHERE url = @url
    `);

    const migrateObservedUrls = db.transaction((rows) => {
      for (const row of rows) {
        const migrated = {
          url: row.url,
          source_id: row.source_id,
          seen_at: row.discovered_at || nowTimestamp(),
          status: row.status === 'done' ? 'processed' : 'observing',
          discovered_at: row.discovered_at || nowTimestamp(),
          post_id: null,
          last_error: row.last_error,
          processed_at: row.processed_at,
          analyze_attempts: 0,
          clean_empty_attempts: 0,
          terminal_reason: null,
        };
        insertSeenUrl.run(migrated);
        updateSeenUrl.run(migrated);
      }
    });

    migrateObservedUrls(observedRows);

    db.exec('DROP TABLE observed_urls');
  }

  const migratedSeenUrlColumns = db.prepare('PRAGMA table_info(seen_urls)').all().map((column) => column.name);
  if (!migratedSeenUrlColumns.includes('page_id')) {
    db.exec('ALTER TABLE seen_urls ADD COLUMN page_id INTEGER');
  }
  if (migratedSeenUrlColumns.includes('review_after')) {
    const rows = db.prepare('SELECT * FROM seen_urls').all();

    db.pragma('foreign_keys = OFF');
    db.exec(`
      DROP TABLE IF EXISTS seen_urls_new;

      CREATE TABLE seen_urls_new (
        url TEXT PRIMARY KEY,
        source_id INTEGER,
        seen_at INTEGER DEFAULT (unixepoch('now') * 1000),
        status TEXT DEFAULT 'processed',
        discovered_at INTEGER DEFAULT (unixepoch('now') * 1000),
        post_id INTEGER,
        last_error TEXT,
        processed_at INTEGER,
        analyze_attempts INTEGER DEFAULT 0,
        clean_empty_attempts INTEGER DEFAULT 0,
        terminal_reason TEXT
      );
    `);

    const insertSeenUrl = db.prepare(`
      INSERT OR IGNORE INTO seen_urls_new
        (url, source_id, seen_at, status, discovered_at, post_id, last_error, processed_at, analyze_attempts, clean_empty_attempts, terminal_reason)
      VALUES
        (@url, @source_id, @seen_at, @status, @discovered_at, @post_id, @last_error, @processed_at, @analyze_attempts, @clean_empty_attempts, @terminal_reason)
    `);
    const migrateSeenUrls = db.transaction((items) => {
      for (const row of items) {
        insertSeenUrl.run({
          url: row.url,
          source_id: row.source_id,
          seen_at: row.seen_at || row.discovered_at || nowTimestamp(),
          status: row.status || 'processed',
          discovered_at: row.discovered_at || row.seen_at || nowTimestamp(),
          post_id: row.post_id || null,
          last_error: row.last_error,
          processed_at: row.processed_at,
          analyze_attempts: Number(row.analyze_attempts || 0),
          clean_empty_attempts: Number(row.clean_empty_attempts || 0),
          terminal_reason: row.terminal_reason || null,
        });
      }
    });

    migrateSeenUrls(rows);

    db.exec(`
      DROP TABLE seen_urls;
      ALTER TABLE seen_urls_new RENAME TO seen_urls;
    `);
    db.pragma('foreign_keys = ON');
  }

  const postColumns = db.prepare('PRAGMA table_info(posts)').all().map((column) => column.name);
  if (postColumns.includes('direction_id') || postColumns.includes('content') || postColumns.includes('raw_content')) {
    const oldPosts = db.prepare('SELECT * FROM posts').all();

    db.pragma('foreign_keys = OFF');
    db.exec(`
      DROP TABLE IF EXISTS posts_new;

      CREATE TABLE IF NOT EXISTS posts_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id INTEGER,
        url TEXT NOT NULL UNIQUE,
        title TEXT,
        is_valuable INTEGER DEFAULT 0,
        analysis_status TEXT DEFAULT 'legacy',
        crawled_at INTEGER DEFAULT (unixepoch('now') * 1000),
        FOREIGN KEY (source_id) REFERENCES sources(id)
      );
    `);

    const insertPost = db.prepare(`
      INSERT OR IGNORE INTO posts_new
        (id, source_id, url, title, is_valuable, analysis_status, crawled_at)
      VALUES
        (@id, @source_id, @url, @title, @is_valuable, @analysis_status, @crawled_at)
    `);

    const migratePosts = db.transaction((rows) => {
      for (const row of rows) {
        if (!row.url) continue;
        insertPost.run({
          id: row.id,
          source_id: row.source_id ?? null,
          url: String(row.url),
          title: String(row.title || ''),
          is_valuable: Number(row.is_valuable || 0),
          analysis_status: String(row.analysis_status || 'legacy'),
          crawled_at: row.crawled_at || nowTimestamp(),
        });
      }
    });

    migratePosts(oldPosts);

    db.exec(`
      DROP TABLE posts;
      ALTER TABLE posts_new RENAME TO posts;
    `);
    db.pragma('foreign_keys = ON');
  }

  const migratedPostColumns = db.prepare('PRAGMA table_info(posts)').all().map((column) => column.name);
  if (!migratedPostColumns.includes('analysis_status')) {
    db.exec("ALTER TABLE posts ADD COLUMN analysis_status TEXT DEFAULT 'legacy'");
  }

  const crawlSiteColumns = db.prepare('PRAGMA table_info(crawl_sites)').all().map((column) => column.name);
  const crawlSiteMigrations = [
    ['name', 'TEXT'],
    ['domain_key', 'TEXT'],
    ['base_url', "TEXT DEFAULT ''"],
    ['is_active', 'INTEGER DEFAULT 1'],
    ['created_at', 'INTEGER'],
    ['updated_at', 'INTEGER'],
    ['deleted_at', 'INTEGER'],
  ];
  for (const [column, definition] of crawlSiteMigrations) {
    if (!crawlSiteColumns.includes(column)) {
      db.exec(`ALTER TABLE crawl_sites ADD COLUMN ${column} ${definition}`);
    }
  }

  const sourceTableColumns = db.prepare('PRAGMA table_info(sources)').all().map((column) => column.name);
  if (!sourceTableColumns.includes('site_id')) {
    db.exec('ALTER TABLE sources ADD COLUMN site_id INTEGER');
  }

  const crawlPageColumns = db.prepare('PRAGMA table_info(crawl_pages)').all().map((column) => column.name);
  const crawlPageMigrations = [
    ['source_id', 'INTEGER'],
    ['name', 'TEXT'],
    ['url', 'TEXT'],
    ['is_active', 'INTEGER DEFAULT 1'],
    ['is_primary', 'INTEGER DEFAULT 0'],
    ['created_at', 'INTEGER'],
    ['updated_at', 'INTEGER'],
    ['deleted_at', 'INTEGER'],
  ];
  for (const [column, definition] of crawlPageMigrations) {
    if (!crawlPageColumns.includes(column)) {
      db.exec(`ALTER TABLE crawl_pages ADD COLUMN ${column} ${definition}`);
    }
  }

  db.pragma('foreign_keys = OFF');
  db.exec(`
    DROP TABLE IF EXISTS vectors;
    DROP TABLE IF EXISTS post_directions;
    DROP TABLE IF EXISTS directions;
  `);
  db.pragma('foreign_keys = ON');

  const opportunityColumns = db.prepare('PRAGMA table_info(opportunities)').all().map((column) => column.name);
  const opportunityMigrations = [
    ['title', 'TEXT'],
    // origin_type: 机会来源归因，system=系统分析发现，manual=手动录入。
    ['origin_type', "TEXT DEFAULT 'system'"],
    ['source_type', 'TEXT'],
    ['opportunity_type', 'TEXT'],
    ['target_user', 'TEXT'],
    ['pain_point', 'TEXT'],
    ['solution', 'TEXT'],
    ['existing_alternatives', 'TEXT'],
    ['where_to_find', 'TEXT'],
    ['why_now', 'TEXT'],
    ['evidence', 'TEXT'],
    ['business_model', 'TEXT'],
    ['traffic_channel', 'TEXT'],
    ['required_skills', 'TEXT'],
    ['required_capital', 'TEXT'],
    ['market_stage', 'TEXT'],
    ['china_advantage', 'TEXT'],
    ['solo_score', 'INTEGER'],
    ['sales_dependency', 'INTEGER'],
    ['automation_potential', 'INTEGER'],
    ['asset_potential', 'INTEGER'],
    ['competition_risk', 'INTEGER'],
    ['speed_to_money', 'INTEGER'],
    ['overall_score', 'REAL'],
    ['score_version', 'INTEGER'],
    ['demand_brief', 'TEXT'],
    ['payment_evidence_level', 'INTEGER'],
    ['payment_evidence_quote', 'TEXT'],
    ['risk_points', 'TEXT'],
    ['next_validation_steps', 'TEXT'],
    ['experiment_plan', 'TEXT'],
    // manual_notes: 用户在任意机会下填写的长备注。
    ['manual_notes', 'TEXT'],
    // 将 AI 路由信息固化到机会表，便于按机会质量直接回看来源模型。
    ['ai_endpoint_index', 'INTEGER'],
    ['ai_base_url_host', 'TEXT'],
    ['ai_provider', 'TEXT'],
    ['ai_model', 'TEXT'],
    ['ai_thinking_type', 'TEXT'],
    ['rejection_reason', 'TEXT'],
    ['rejection_tag', 'TEXT'],
    ['rejected_at', 'INTEGER'],
    ['label', "TEXT DEFAULT 'pending'"],
    ['created_at', 'INTEGER'],
  ];

  for (const [column, definition] of opportunityMigrations) {
    if (!opportunityColumns.includes(column)) {
      db.exec(`ALTER TABLE opportunities ADD COLUMN ${column} ${definition}`);
    }
  }
  db.exec(`
    UPDATE opportunities
    SET origin_type = 'system'
    WHERE origin_type IS NULL OR TRIM(origin_type) = ''
  `);

  const migratedOpportunityColumns = db.prepare('PRAGMA table_info(opportunities)').all().map((column) => column.name);
  if (migratedOpportunityColumns.includes('status') && migratedOpportunityColumns.includes('label')) {
    db.exec(`
      UPDATE opportunities
      SET label = CASE status
        WHEN 'favorite' THEN 'focus'
        WHEN 'validating' THEN 'consider'
        WHEN 'validated' THEN 'focus'
        WHEN 'rejected' THEN 'rejected'
        WHEN 'new' THEN 'pending'
        ELSE COALESCE(NULLIF(label, ''), 'pending')
      END
      WHERE label IS NULL OR label = '' OR label = 'pending';
    `);

    try {
      db.exec('ALTER TABLE opportunities DROP COLUMN status');
    } catch (err) {
      // Older SQLite versions may not support DROP COLUMN; the app no longer reads status.
    }
  }

  const hardRejectRuleColumns = db.prepare('PRAGMA table_info(hard_reject_rules)').all().map((column) => column.name);
  const hardRejectRuleMigrations = [
    ['keyword', 'TEXT'],
    ['description', 'TEXT'],
    ['is_active', 'INTEGER DEFAULT 1'],
    ['created_at', 'INTEGER'],
  ];

  for (const [column, definition] of hardRejectRuleMigrations) {
    if (!hardRejectRuleColumns.includes(column)) {
      db.exec(`ALTER TABLE hard_reject_rules ADD COLUMN ${column} ${definition}`);
    }
  }

  const aiRequestLogColumns = db.prepare('PRAGMA table_info(ai_request_logs)').all().map((column) => column.name);
  const aiRequestLogMigrations = [
    ['source_id', 'INTEGER'],
    ['post_id', 'INTEGER'],
    ['endpoint_id', 'TEXT'],
    ['analysis_id', 'INTEGER'],
    ['post_url', 'TEXT'],
    ['post_title', 'TEXT'],
    ['ai_endpoint_index', 'INTEGER'],
    ['ai_base_url_host', 'TEXT'],
    ['ai_provider', 'TEXT'],
    ['ai_model', 'TEXT'],
    ['ai_thinking_type', 'TEXT'],
    ['request_type', 'TEXT'],
    ['is_valuable', 'INTEGER'],
    ['error_message', 'TEXT'],
    ['status', 'TEXT'],
    ['duration_ms', 'INTEGER'],
    ['opportunity_count', 'INTEGER'],
    ['created_at', 'INTEGER'],
  ];
  for (const [column, definition] of aiRequestLogMigrations) {
    // 兼容升级：旧库没有这些字段时自动补齐，避免手动迁移数据库。
    if (!aiRequestLogColumns.includes(column)) {
      db.exec(`ALTER TABLE ai_request_logs ADD COLUMN ${column} ${definition}`);
    }
  }
  db.exec(`
    UPDATE ai_request_logs
    SET request_type = CASE
      WHEN post_title = '[设置页 endpoint 检测]' THEN 'test'
      ELSE 'analysis'
    END
    WHERE request_type IS NULL OR TRIM(request_type) = ''
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_crawl_sites_domain ON crawl_sites(domain_key);
    CREATE INDEX IF NOT EXISTS idx_sources_site ON sources(site_id);
    CREATE INDEX IF NOT EXISTS idx_crawl_pages_source ON crawl_pages(source_id);
    CREATE INDEX IF NOT EXISTS idx_seen_urls_source_page_status ON seen_urls(source_id, page_id, status);\n    CREATE INDEX IF NOT EXISTS idx_seen_urls_source_status_discovered ON seen_urls(source_id, status, discovered_at);\n    CREATE INDEX IF NOT EXISTS idx_posts_source_valuable ON posts(source_id, is_valuable);
    CREATE INDEX IF NOT EXISTS idx_post_ai_analyses_post ON post_ai_analyses(post_id);
    CREATE INDEX IF NOT EXISTS idx_post_ai_analyses_endpoint ON post_ai_analyses(endpoint_id);
    CREATE INDEX IF NOT EXISTS idx_post_ai_results_post ON post_ai_opportunity_results(post_id);
    CREATE INDEX IF NOT EXISTS idx_post_ai_results_opportunity ON post_ai_opportunity_results(opportunity_id);
    CREATE INDEX IF NOT EXISTS idx_radar_sources_project ON radar_sources(project_id);
    CREATE INDEX IF NOT EXISTS idx_radar_pages_project ON radar_pages(project_id);
    CREATE INDEX IF NOT EXISTS idx_radar_pages_source ON radar_pages(source_id);
    CREATE INDEX IF NOT EXISTS idx_radar_extract_rules_page ON radar_extract_rules(page_id);
    CREATE INDEX IF NOT EXISTS idx_radar_runs_project ON radar_runs(project_id);
    CREATE INDEX IF NOT EXISTS idx_radar_raw_items_lookup ON radar_raw_items(project_id, source_id, page_id, normalized_raw_name);
    CREATE INDEX IF NOT EXISTS idx_radar_entities_project ON radar_entities(project_id);
    CREATE INDEX IF NOT EXISTS idx_radar_observations_lookup ON radar_observations(project_id, entity_id, source_id, page_id);
    DROP INDEX IF EXISTS uniq_radar_entities_project_unique_name;
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_radar_entities_project_unique_name_active
      ON radar_entities(project_id, unique_name)
      WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_radar_entity_aliases_project_normalized_name ON radar_entity_aliases(project_id, normalized_raw_name);
  `);

  const radarProjectColumns = db.prepare('PRAGMA table_info(radar_projects)').all().map((column) => column.name);
  const radarProjectMigrations = [
    ['name', 'TEXT'],
    ['description', "TEXT DEFAULT ''"],
    ['object_type', "TEXT DEFAULT 'item'"],
    ['is_active', 'INTEGER DEFAULT 1'],
    ['created_at', 'INTEGER'],
    ['updated_at', 'INTEGER'],
    ['deleted_at', 'INTEGER'],
  ];
  for (const [column, definition] of radarProjectMigrations) {
    if (!radarProjectColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_projects ADD COLUMN ${column} ${definition}`);
    }
  }

  const radarSourceColumns = db.prepare('PRAGMA table_info(radar_sources)').all().map((column) => column.name);
  const radarSourceMigrations = [
    ['project_id', 'INTEGER'],
    ['name', 'TEXT'],
    ['base_url', "TEXT DEFAULT ''"],
    ['source_type', "TEXT DEFAULT 'website'"],
    ['is_active', 'INTEGER DEFAULT 1'],
    ['created_at', 'INTEGER'],
    ['updated_at', 'INTEGER'],
    ['deleted_at', 'INTEGER'],
  ];
  for (const [column, definition] of radarSourceMigrations) {
    if (!radarSourceColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_sources ADD COLUMN ${column} ${definition}`);
    }
  }

  const radarPageColumns = db.prepare('PRAGMA table_info(radar_pages)').all().map((column) => column.name);
  const radarPageMigrations = [
    ['project_id', 'INTEGER'],
    ['source_id', 'INTEGER'],
    ['name', 'TEXT'],
    ['url', 'TEXT'],
    ['page_type', "TEXT DEFAULT 'list'"],
    ['pagination_enabled', 'INTEGER DEFAULT 0'],
    ['url_template', "TEXT DEFAULT ''"],
    ['page_start', 'INTEGER DEFAULT 1'],
    ['page_limit', 'INTEGER DEFAULT 5'],
    ['is_active', 'INTEGER DEFAULT 1'],
    ['created_at', 'INTEGER'],
    ['updated_at', 'INTEGER'],
    ['deleted_at', 'INTEGER'],
  ];
  for (const [column, definition] of radarPageMigrations) {
    if (!radarPageColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_pages ADD COLUMN ${column} ${definition}`);
    }
  }

  const radarExtractRuleColumns = db.prepare('PRAGMA table_info(radar_extract_rules)').all().map((column) => column.name);
  const radarExtractRuleMigrations = [
    ['project_id', 'INTEGER'],
    ['page_id', 'INTEGER'],
    ['selector_type', "TEXT DEFAULT 'css'"],
    ['selector_text', "TEXT DEFAULT ''"],
    ['item_selector', 'TEXT'],
    ['name_selector', "TEXT DEFAULT ''"],
    ['link_selector', "TEXT DEFAULT ''"],
    ['attr_name', "TEXT DEFAULT ''"],
    ['is_active', 'INTEGER DEFAULT 1'],
    ['created_at', 'INTEGER'],
    ['updated_at', 'INTEGER'],
  ];
  for (const [column, definition] of radarExtractRuleMigrations) {
    if (!radarExtractRuleColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_extract_rules ADD COLUMN ${column} ${definition}`);
    }
  }

  const radarRunColumns = db.prepare('PRAGMA table_info(radar_runs)').all().map((column) => column.name);
  const radarRunMigrations = [
    ['project_id', 'INTEGER'],
    ['started_at', 'INTEGER'],
    ['finished_at', 'INTEGER'],
    ['status', "TEXT DEFAULT 'running'"],
    ['total_pages', 'INTEGER DEFAULT 0'],
    ['total_raw_items', 'INTEGER DEFAULT 0'],
    ['new_raw_items', 'INTEGER DEFAULT 0'],
    ['error_message', "TEXT DEFAULT ''"],
  ];
  for (const [column, definition] of radarRunMigrations) {
    if (!radarRunColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_runs ADD COLUMN ${column} ${definition}`);
    }
  }

  const radarRawItemColumns = db.prepare('PRAGMA table_info(radar_raw_items)').all().map((column) => column.name);
  const radarRawItemMigrations = [
    ['project_id', 'INTEGER'],
    ['source_id', 'INTEGER'],
    ['page_id', 'INTEGER'],
    ['run_id', 'INTEGER'],
    ['raw_name', 'TEXT'],
    ['raw_url', "TEXT DEFAULT ''"],
    ['normalized_url', "TEXT DEFAULT ''"],
    ['normalized_raw_name', "TEXT DEFAULT ''"],
    ['first_seen_at', 'INTEGER'],
    ['last_seen_at', 'INTEGER'],
    ['seen_count', 'INTEGER DEFAULT 1'],
    ['entity_id', 'INTEGER'],
    ['review_status', "TEXT DEFAULT 'unread'"],
    ['reviewed_at', 'INTEGER'],
    ['review_note', 'TEXT'],
  ];
  for (const [column, definition] of radarRawItemMigrations) {
    if (!radarRawItemColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_raw_items ADD COLUMN ${column} ${definition}`);
    }
  }
  const radarEntityColumns = db.prepare('PRAGMA table_info(radar_entities)').all().map((column) => column.name);
  const radarEntityMigrations = [
    ['project_id', 'INTEGER'],
    ['unique_name', 'TEXT'],
    ['entity_type', "TEXT DEFAULT 'item'"],
    ['note', "TEXT DEFAULT ''"],
    ['created_at', 'INTEGER'],
    ['updated_at', 'INTEGER'],
    ['deleted_at', 'INTEGER'],
  ];
  for (const [column, definition] of radarEntityMigrations) {
    if (!radarEntityColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_entities ADD COLUMN ${column} ${definition}`);
    }
  }

  const radarAliasColumns = db.prepare('PRAGMA table_info(radar_entity_aliases)').all().map((column) => column.name);
  const radarAliasMigrations = [
    ['project_id', 'INTEGER'],
    ['entity_id', 'INTEGER'],
    ['raw_name', 'TEXT'],
    ['normalized_raw_name', 'TEXT'],
    ['created_at', 'INTEGER'],
  ];
  for (const [column, definition] of radarAliasMigrations) {
    if (!radarAliasColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_entity_aliases ADD COLUMN ${column} ${definition}`);
    }
  }

  const radarObservationColumns = db.prepare('PRAGMA table_info(radar_observations)').all().map((column) => column.name);
  const radarObservationMigrations = [
    ['project_id', 'INTEGER'],
    ['entity_id', 'INTEGER'],
    ['source_id', 'INTEGER'],
    ['page_id', 'INTEGER'],
    ['raw_item_id', 'INTEGER'],
    ['first_seen_at', 'INTEGER'],
    ['last_seen_at', 'INTEGER'],
    ['seen_count', 'INTEGER DEFAULT 1'],
  ];
  for (const [column, definition] of radarObservationMigrations) {
    if (!radarObservationColumns.includes(column)) {
      db.exec(`ALTER TABLE radar_observations ADD COLUMN ${column} ${definition}`);
    }
  }

  migrateTimestampColumns();
  fixPreviouslyLocalParsedUtcTimestamps();
  normalizeTimestampSchemas();
  migrateTimestampColumns();
  ensureCrawlStructure();
  restoreRetryablePostsPreviouslyMarkedCompleted();
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_radar_raw_items_normalized_url
      ON radar_raw_items(project_id, source_id, normalized_url);
  `);
}

function syncSourcePrimaryPageUrl(sourceId) {
  const primary = selectPreferredPrimaryPage(sourceId, true);
  if (!primary) return null;

  try {
    db.prepare('UPDATE sources SET url = ? WHERE id = ?').run(primary.url, sourceId);
  } catch (err) {
    if (isUniqueConstraintError(err, 'sources', 'url')) {
      throw new Error('primary_page_url_conflict');
    }
    throw err;
  }
  if (Number(primary.is_primary) !== 1) {
    db.prepare('UPDATE crawl_pages SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE source_id = ? AND deleted_at IS NULL')
      .run(primary.id, sourceId);
  }
  return primary;
}

function ensurePrimaryPageForSource(source) {
  if (!source || !source.id) return null;
  const existing = db.prepare(`
    SELECT *
    FROM crawl_pages
    WHERE source_id = ?
      AND deleted_at IS NULL
      AND url = ?
    ORDER BY is_primary DESC, id ASC
    LIMIT 1
  `).get(source.id, source.url);
  const ts = nowTimestamp();
  if (existing) {
    if (Number(existing.is_primary) !== 1) {
      db.prepare('UPDATE crawl_pages SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE source_id = ? AND deleted_at IS NULL')
        .run(existing.id, source.id);
    }
    return existing;
  }

  db.prepare(`
    INSERT INTO crawl_pages (source_id, name, url, is_active, is_primary, created_at, updated_at)
    VALUES (?, ?, ?, 1, 1, ?, ?)
  `).run(source.id, source.name || '默认入口页', source.url, ts, ts);
  db.prepare('UPDATE crawl_pages SET is_primary = CASE WHEN id = last_insert_rowid() THEN 1 ELSE 0 END WHERE source_id = ? AND deleted_at IS NULL')
    .run(source.id);
  return db.prepare('SELECT * FROM crawl_pages WHERE id = last_insert_rowid()').get();
}

function ensureSiteForSource(source) {
  if (!source || !source.id) return null;
  if (source.site_id) {
    return db.prepare('SELECT * FROM crawl_sites WHERE id = ?').get(source.site_id) || null;
  }

  const domainKey = extractDomainKey(source.url) || `source-${source.id}`;
  let site = db.prepare(`
    SELECT *
    FROM crawl_sites
    WHERE domain_key = ?
      AND deleted_at IS NULL
    ORDER BY id ASC
    LIMIT 1
  `).get(domainKey);
  const ts = nowTimestamp();
  if (!site) {
    const name = buildSiteNameFromSource(source);
    const baseUrl = buildSiteBaseUrl(source.url);
    const info = db.prepare(`
      INSERT INTO crawl_sites (name, domain_key, base_url, is_active, created_at, updated_at)
      VALUES (?, ?, ?, 1, ?, ?)
    `).run(name, domainKey, baseUrl, ts, ts);
    site = db.prepare('SELECT * FROM crawl_sites WHERE id = ?').get(info.lastInsertRowid);
  }
  db.prepare('UPDATE sources SET site_id = ? WHERE id = ?').run(site.id, source.id);
  return site;
}

function ensureCrawlStructure() {
  const sources = db.prepare('SELECT * FROM sources WHERE deleted_at IS NULL ORDER BY id ASC').all();
  const assignPageId = db.prepare(`
    -- page_id 仅记录“首次发现这个 URL 的入口页”，不是多入口来源关系表。
    UPDATE seen_urls
    SET page_id = ?
    WHERE source_id = ?
      AND page_id IS NULL
  `);
  for (const source of sources) {
    ensureSiteForSource(source);
    const primaryPage = ensurePrimaryPageForSource(source);
    if (primaryPage) {
      assignPageId.run(primaryPage.id, source.id);
      syncSourcePrimaryPageUrl(source.id);
    }
  }
}

function addSource(name, url, analyzeLimit = 3, sourceType = 'auto', observationDelayHours = 24, discoverPageLimit = 1, siteId = null, analysisType = undefined) {
  const existing = db.prepare('SELECT * FROM sources WHERE url = ?').get(url);
  if (existing) {
    if (existing.deleted_at) {
      db
        .prepare('UPDATE sources SET name = ?, max_pages = ?, source_type = ?, observation_delay_hours = ?, discover_page_limit = ?, is_active = 1, deleted_at = NULL, site_id = COALESCE(?, site_id), analysis_type = COALESCE(?, analysis_type) WHERE id = ?')
        .run(name, analyzeLimit, sourceType, observationDelayHours, discoverPageLimit, siteId, analysisType ?? null, existing.id);
      const restored = db.prepare('SELECT * FROM sources WHERE id = ?').get(existing.id);
      if (!siteId) ensureSiteForSource(restored);
      ensurePrimaryPageForSource(restored);
      syncSourcePrimaryPageUrl(restored.id);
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

  const stmt = db.prepare('INSERT INTO sources (site_id, name, url, max_pages, source_type, observation_delay_hours, discover_page_limit, analysis_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const info = stmt.run(siteId, name, url, analyzeLimit, sourceType, observationDelayHours, discoverPageLimit, analysisType ?? 'demand');
  const inserted = db.prepare('SELECT * FROM sources WHERE id = ?').get(info.lastInsertRowid);
  if (!siteId) ensureSiteForSource(inserted);
  ensurePrimaryPageForSource(inserted);
  syncSourcePrimaryPageUrl(inserted.id);
  return {
    ...db.prepare('SELECT * FROM sources WHERE id = ?').get(info.lastInsertRowid),
    restored: false,
  };
}

function getSources() {
  // Avoid joining crawl_pages × seen_urls × posts into a large intermediate result.
  // Each aggregate is calculated independently, preventing row multiplication as the database grows.
  return db.prepare(`
    SELECT
      s.*,
      cs.name AS site_name,
      cs.domain_key AS site_domain_key,
      cs.is_active AS site_is_active,
      (SELECT COUNT(*) FROM crawl_pages cp
        WHERE cp.source_id = s.id AND cp.deleted_at IS NULL) AS page_count,
      (SELECT cp2.url FROM crawl_pages cp2
        WHERE cp2.source_id = s.id AND cp2.deleted_at IS NULL
        ORDER BY (CASE WHEN cp2.is_active != 0 AND cp2.is_primary = 1 THEN 0
          WHEN cp2.is_active != 0 THEN 1
          WHEN cp2.is_primary = 1 THEN 2 ELSE 3 END), cp2.created_at ASC, cp2.id ASC
        LIMIT 1) AS primary_page_url,
      (SELECT COUNT(*) FROM seen_urls su WHERE su.source_id = s.id) AS seen_url_count,
      (SELECT COUNT(*) FROM seen_urls su WHERE su.source_id = s.id AND su.status = 'observing' AND ${businessObservationFilter('su','s')}) AS observed_url_count,
      (SELECT COUNT(*) FROM seen_urls su WHERE su.source_id = s.id AND su.status = 'observing' AND ${businessObservationFilter('su','s')}
        AND (su.discovered_at + COALESCE(s.observation_delay_hours, 24) * 3600000) <= (unixepoch('now') * 1000)) AS due_observed_url_count,
      (SELECT COUNT(*) FROM posts p WHERE p.source_id = s.id) AS post_count,
      (SELECT COUNT(*) FROM posts p WHERE p.source_id = s.id AND p.is_valuable = 1) AS valuable_post_count
    FROM sources s
    LEFT JOIN crawl_sites cs ON cs.id = s.site_id AND cs.deleted_at IS NULL
    WHERE s.deleted_at IS NULL
    ORDER BY s.created_at DESC, s.id DESC
  `).all();
}

function getSourceById(id) {
  return db.prepare(`
    SELECT
      s.*,
      cs.name AS site_name,
      cs.domain_key AS site_domain_key,
      cs.is_active AS site_is_active,
      (
        SELECT COUNT(*)
        FROM crawl_pages cp
        WHERE cp.source_id = s.id
          AND cp.deleted_at IS NULL
      ) AS page_count,
      (
        SELECT cp.url
        FROM crawl_pages cp
        WHERE cp.source_id = s.id
          AND cp.deleted_at IS NULL
        ORDER BY (CASE WHEN cp.is_active != 0 AND cp.is_primary = 1 THEN 0
          WHEN cp.is_active != 0 THEN 1
          WHEN cp.is_primary = 1 THEN 2
          ELSE 3 END), cp.created_at ASC, cp.id ASC
        LIMIT 1
      ) AS primary_page_url
    FROM sources s
    LEFT JOIN crawl_sites cs ON cs.id = s.site_id AND cs.deleted_at IS NULL
    WHERE s.id = ?
      AND s.deleted_at IS NULL
  `).get(id);
}

function listCrawlSites() {
  return db.prepare(`
    SELECT
      cs.*,
      COUNT(DISTINCT s.id) AS profile_count,
      COUNT(DISTINCT cp.id) AS page_count
    FROM crawl_sites cs
    LEFT JOIN sources s ON s.site_id = cs.id AND s.deleted_at IS NULL
    LEFT JOIN crawl_pages cp ON cp.source_id = s.id AND cp.deleted_at IS NULL
    WHERE cs.deleted_at IS NULL
    GROUP BY cs.id
    ORDER BY cs.created_at DESC, cs.id DESC
  `).all();
}

function getCrawlSiteById(id) {
  return db.prepare('SELECT * FROM crawl_sites WHERE id = ? AND deleted_at IS NULL').get(id);
}

function createCrawlSite({ name, base_url = '' }) {
  const trimmedName = String(name || '').trim();
  if (!trimmedName) throw new Error('site name is required');
  const domainKey = extractDomainKey(base_url) || trimmedName.toLowerCase();
  const ts = nowTimestamp();
  const info = db.prepare(`
    INSERT INTO crawl_sites (name, domain_key, base_url, is_active, created_at, updated_at)
    VALUES (?, ?, ?, 1, ?, ?)
  `).run(trimmedName, domainKey, String(base_url || '').trim(), ts, ts);
  return getCrawlSiteById(info.lastInsertRowid);
}

function updateCrawlSite(id, data = {}) {
  const existing = getCrawlSiteById(id);
  if (!existing) return null;
  const nextName = Object.prototype.hasOwnProperty.call(data, 'name') ? String(data.name || '').trim() : existing.name;
  const nextBaseUrl = Object.prototype.hasOwnProperty.call(data, 'base_url')
    ? String(data.base_url || '').trim()
    : String(existing.base_url || '');
  const nextIsActive = Object.prototype.hasOwnProperty.call(data, 'is_active')
    ? (data.is_active ? 1 : 0)
    : existing.is_active;
  const nextDomainKey = extractDomainKey(nextBaseUrl) || String(existing.domain_key || '').trim() || nextName.toLowerCase();
  db.prepare(`
    UPDATE crawl_sites
    SET name = ?, domain_key = ?, base_url = ?, is_active = ?, updated_at = ?
    WHERE id = ?
  `).run(nextName, nextDomainKey, nextBaseUrl, nextIsActive, nowTimestamp(), id);
  return getCrawlSiteById(id);
}

function deleteCrawlSite(id) {
  return db.transaction((siteId) => {
    const ts = nowTimestamp();
    db.prepare('UPDATE crawl_sites SET deleted_at = ?, is_active = 0, updated_at = ? WHERE id = ?').run(ts, ts, siteId);
    db.prepare('UPDATE sources SET deleted_at = ?, is_active = 0 WHERE site_id = ?').run(ts, siteId);
    db.prepare('UPDATE crawl_pages SET deleted_at = ?, is_active = 0, updated_at = ? WHERE source_id IN (SELECT id FROM sources WHERE site_id = ?)').run(ts, ts, siteId);
    return { deletedSiteId: siteId };
  })(id);
}

function createProfile(siteId, data = {}) {
  const site = getCrawlSiteById(siteId);
  if (!site) throw new Error('site_not_found');
  const profile = addSource(
    data.name,
    data.url,
    data.analyzeLimit,
    data.sourceType,
    data.observationDelayHours,
    data.discoverPageLimit,
    siteId,
    data.analysisType,
  );
  return getSourceById(profile.id);
}

function updateProfile(id, data = {}) {
  const source = getSourceById(id);
  if (!source) return null;
  const nextName = Object.prototype.hasOwnProperty.call(data, 'name') ? String(data.name || '').trim() : source.name;
  const nextSourceType = Object.prototype.hasOwnProperty.call(data, 'source_type') ? data.source_type : source.source_type;
  const nextIsActive = Object.prototype.hasOwnProperty.call(data, 'is_active') ? (data.is_active ? 1 : 0) : source.is_active;
  const nextSiteId = Object.prototype.hasOwnProperty.call(data, 'site_id') ? Number(data.site_id) : source.site_id;
  db.prepare(`
    UPDATE sources
    SET name = ?, source_type = ?, is_active = ?, site_id = ?, analysis_type = ?
    WHERE id = ?
  `).run(nextName, nextSourceType, nextIsActive, nextSiteId || null, data.analysis_type ?? source.analysis_type, id);
  return getSourceById(id);
}

function listPagesBySourceId(sourceId) {
  return db.prepare(`
    SELECT
      cp.*,
      COUNT(DISTINCT CASE WHEN su.status = 'observing' AND ${businessObservationFilter('su','s')} THEN su.url END) AS observed_url_count,
      COUNT(DISTINCT CASE
        WHEN su.status = 'observing' AND ${businessObservationFilter('su','s')}
          AND (su.discovered_at + COALESCE(s.observation_delay_hours, 24) * 3600000) <= (unixepoch('now') * 1000)
        THEN su.url
      END) AS due_observed_url_count,
      COUNT(DISTINCT su.url) AS seen_url_count
    FROM crawl_pages cp
    JOIN sources s ON s.id = cp.source_id
    LEFT JOIN seen_urls su ON su.page_id = cp.id
    WHERE cp.source_id = ?
      AND cp.deleted_at IS NULL
    GROUP BY cp.id
    ORDER BY cp.is_primary DESC, cp.created_at ASC, cp.id ASC
  `).all(sourceId);
}

function getCrawlPageById(id) {
  return db.prepare(`
    SELECT cp.*, s.name AS source_name, s.site_id, s.source_type, s.max_pages, s.discover_page_limit, s.observation_delay_hours
    FROM crawl_pages cp
    JOIN sources s ON s.id = cp.source_id
    WHERE cp.id = ?
      AND cp.deleted_at IS NULL
      AND s.deleted_at IS NULL
  `).get(id);
}

function createCrawlPage(sourceId, data = {}) {
  const source = getSourceById(sourceId);
  if (!source) throw new Error('source_not_found');
  const ts = nowTimestamp();
  const isPrimary = data.is_primary ? 1 : 0;
  const info = db.prepare(`
    INSERT INTO crawl_pages (source_id, name, url, is_active, is_primary, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    sourceId,
    String(data.name || '').trim() || `${source.name} 页面`,
    String(data.url || '').trim(),
    Object.prototype.hasOwnProperty.call(data, 'is_active') ? (data.is_active ? 1 : 0) : 1,
    isPrimary,
    ts,
    ts,
  );
  if (isPrimary) {
    db.prepare('UPDATE crawl_pages SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE source_id = ? AND deleted_at IS NULL')
      .run(info.lastInsertRowid, sourceId);
  }
  const page = getCrawlPageById(info.lastInsertRowid);
  syncSourcePrimaryPageUrl(sourceId);
  return page;
}

function updateCrawlPage(id, data = {}) {
  const page = getCrawlPageById(id);
  if (!page) return null;
  const nextName = Object.prototype.hasOwnProperty.call(data, 'name') ? String(data.name || '').trim() : page.name;
  const nextUrl = Object.prototype.hasOwnProperty.call(data, 'url') ? String(data.url || '').trim() : page.url;
  const nextIsActive = Object.prototype.hasOwnProperty.call(data, 'is_active') ? (data.is_active ? 1 : 0) : page.is_active;
  const nextIsPrimary = Object.prototype.hasOwnProperty.call(data, 'is_primary') ? (data.is_primary ? 1 : 0) : page.is_primary;
  const activePageCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM crawl_pages
    WHERE source_id = ?
      AND deleted_at IS NULL
      AND is_active != 0
      AND id != ?
  `).get(page.source_id, id).count;
  if (Number(page.is_active) !== 0 && nextIsActive === 0 && activePageCount <= 0) {
    throw new Error('cannot_disable_last_active_page');
  }
  db.prepare(`
    UPDATE crawl_pages
    SET name = ?, url = ?, is_active = ?, is_primary = ?, updated_at = ?
    WHERE id = ?
  `).run(nextName, nextUrl, nextIsActive, nextIsPrimary, nowTimestamp(), id);
  if (nextIsPrimary) {
    db.prepare('UPDATE crawl_pages SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE source_id = ? AND deleted_at IS NULL')
      .run(id, page.source_id);
  }
  syncSourcePrimaryPageUrl(page.source_id);
  return getCrawlPageById(id);
}

function deleteCrawlPage(id) {
  const page = getCrawlPageById(id);
  if (!page) return { deleted: 0 };
  const remainingCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM crawl_pages
    WHERE source_id = ?
      AND deleted_at IS NULL
  `).get(page.source_id).count;
  if (Number(remainingCount) <= 1) {
    throw new Error('cannot_delete_last_page');
  }
  db.prepare('UPDATE crawl_pages SET deleted_at = ?, is_active = 0, updated_at = ? WHERE id = ?').run(nowTimestamp(), nowTimestamp(), id);
  syncSourcePrimaryPageUrl(page.source_id);
  return { deleted: 1 };
}

function getSourcePrimaryPage(sourceId) {
  return selectPreferredPrimaryPage(sourceId, true);
}

function getCrawlSitesTree() {
  const sites = listCrawlSites();
  const profiles = getSources();
  const pagesBySourceId = new Map();
  for (const profile of profiles) {
    pagesBySourceId.set(profile.id, listPagesBySourceId(profile.id));
  }
  return sites.map((site) => ({
    ...site,
    profiles: profiles
      .filter((profile) => Number(profile.site_id) === Number(site.id))
      .map((profile) => ({
        ...profile,
        pages: pagesBySourceId.get(profile.id) || [],
      })),
  }));
}

function listEnabledPagesBySourceId(sourceId) {
  return listPagesBySourceId(sourceId).filter((page) => Number(page.is_active) !== 0);
}

function toggleSource(id, isActive) {
  return db.prepare('UPDATE sources SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, id);
}

function updateSourceMaxPages(id, maxPages) {
  return db.prepare('UPDATE sources SET max_pages = ? WHERE id = ?').run(maxPages, id);
}

function updateSourceCrawlSettings(id, analyzeLimit, observationDelayHours, discoverPageLimit) {
  return db
    .prepare('UPDATE sources SET max_pages = ?, observation_delay_hours = ?, discover_page_limit = ? WHERE id = ?')
    .run(analyzeLimit, observationDelayHours, discoverPageLimit, id);
}

const updateBatchSourceCrawlSettings = db.transaction((updates) => {
  let count = 0;
  for (const { id, analyzeLimit, observationDelayHours, discoverPageLimit } of updates) {
    const result = updateSourceCrawlSettings(id, analyzeLimit, observationDelayHours, discoverPageLimit);
    if (result.changes !== 1) throw new Error(`规则组 ${id} 不存在，已撤销批量修改。`);
    count += result.changes;
  }
  return count;
});

function updateSourceDiscoveryTime(id) {
  return db
    .prepare('UPDATE sources SET last_discovered_at = ? WHERE id = ?')
    .run(nowTimestamp(), id);
}

function updateSourceAnalyzeTime(id) {
  const ts = nowTimestamp();
  return db
    .prepare('UPDATE sources SET last_analyzed_at = ?, last_crawled_at = ? WHERE id = ?')
    .run(ts, ts, id);
}

function updateSourceAnalyzeStats(id, hitRate) {
  const ts = nowTimestamp();
  return db
    .prepare('UPDATE sources SET hit_rate = ?, last_analyzed_at = ?, last_crawled_at = ? WHERE id = ?')
    .run(hitRate, ts, ts, id);
}

function clearSourceCollectedData(sourceId) {
  const clearData = db.transaction((id) => {
    db.prepare(`
      DELETE FROM post_opportunities
      WHERE post_id IN (
        SELECT id FROM posts WHERE source_id = ?
      )
    `).run(id);

    const deletedObservedUrls = db
      .prepare("SELECT COUNT(*) AS count FROM seen_urls WHERE source_id = ? AND status = 'observing'")
      .get(id).count;
    const deletedPosts = db.prepare('DELETE FROM posts WHERE source_id = ?').run(id).changes;
    const deletedSeenUrls = db.prepare('DELETE FROM seen_urls WHERE source_id = ?').run(id).changes;

    db.prepare('UPDATE sources SET hit_rate = 0, last_crawled_at = NULL, last_discovered_at = NULL, last_analyzed_at = NULL WHERE id = ?').run(id);

    return {
      deletedPosts,
      deletedSeenUrls,
      deletedObservedUrls,
    };
  });

  return clearData(sourceId);
}

function deleteSource(sourceId) {
  const deleteData = db.transaction((id) => {
    const ts = nowTimestamp();
    const result = db.prepare('UPDATE sources SET deleted_at = ?, is_active = 0 WHERE id = ?').run(ts, id);
    db.prepare('UPDATE crawl_pages SET deleted_at = ?, is_active = 0, updated_at = ? WHERE source_id = ?').run(ts, ts, id);

    return {
      softDeletedSources: result.changes,
    };
  });

  return deleteData(sourceId);
}

function resetDatabase() {
  const reset = db.transaction(() => {
    const tables = [
      'opportunity_validation_logs',
      'opportunity_experiments',
      'opportunity_vectors',
      'opportunity_blacklist_hits',
      'opportunity_blacklist',
      'signal_clusters',
      'signal_extraction_runs',
      'ai_request_logs',
      'post_ai_opportunity_results',
      'post_ai_analyses',
      'post_opportunities',
      'post_digests',
      'posts',
      'opportunities',
      'hard_reject_rules',
      'seen_urls',
      'url_rules',
      'url_replace_rules',
      'content_clean_rules',
      'sources',
    ];

    const counts = {};
    for (const table of tables) {
      counts[table] = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
      db.prepare(`DELETE FROM ${table}`).run();
    }

    db
      .prepare(`DELETE FROM sqlite_sequence WHERE name IN (${tables.map(() => '?').join(', ')})`)
      .run(...tables);

    return counts;
  });

  return reset();
}

function getSourceCollectedUrls(sourceId, page = 1, pageSize = 20, urlKeyword = '', pageId = null) {
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safePageSize;
  const keyword = String(urlKeyword || '').trim();
  const params = {
    sourceId,
    limit: safePageSize,
    offset,
    pageId: pageId ? Number(pageId) : null,
  };

  const baseCte = `
    WITH grouped AS (
      SELECT
        url,
        COALESCE(processed_at, seen_at, discovered_at) AS collected_at
      FROM seen_urls
      WHERE source_id = @sourceId
      ${pageId ? 'AND page_id = @pageId' : ''}
      ${keyword ? "AND url LIKE @urlKeyword ESCAPE '\\'" : ''}
    )
  `;
  if (keyword) {
    const escapedKeyword = keyword
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');
    params.urlKeyword = `%${escapedKeyword}%`;
  }

  const total = db
    .prepare(`${baseCte} SELECT COUNT(*) AS count FROM grouped`)
    .get(params).count;

  const items = db
    .prepare(`
      ${baseCte}
      SELECT
        g.url,
        g.collected_at,
        su.status AS url_status,
        su.post_id,
        su.page_id,
        su.processed_at,
        su.analyze_attempts,
        su.clean_empty_attempts,
        su.last_error,
        su.terminal_reason
      FROM grouped g
      JOIN seen_urls su ON su.source_id = @sourceId AND su.url = g.url
      ORDER BY g.collected_at DESC, g.url DESC
      LIMIT @limit OFFSET @offset
    `)
    .all(params);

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

function urlObserved(url) {
  const row = db.prepare("SELECT 1 FROM seen_urls WHERE url = ? AND status = 'observing'").get(url);
  return Boolean(row);
}

function addObservedUrls(sourceId, urls, pageId = null) {
  if (!Array.isArray(urls) || urls.length === 0) {
    return {
      added: 0,
      existing: 0,
    };
  }

  const insert = db.prepare(`
    -- page_id 记录首次把该 URL 放入观察池的入口页。
    INSERT OR IGNORE INTO seen_urls
      (url, source_id, page_id, seen_at, status, discovered_at)
    VALUES
      (?, ?, ?, ?, 'observing', ?)
  `);

  const insertMany = db.transaction((items) => {
    let added = 0;
    const addedUrls = [];
    for (const url of items) {
      const now = nowTimestamp();
      const changes = insert.run(url, sourceId, pageId, now, now).changes;
      if (changes > 0) {
        added += changes;
        addedUrls.push(url);
      }
    }
    return {
      added,
      addedUrls,
    };
  });

  const result = insertMany(urls);
  return {
    added: result.added,
    existing: urls.length - result.added,
    addedUrls: result.addedUrls,
  };
}

function getDueObservedUrls(sourceId, limit, observationDelayHours = 24, pageId = null) {
  const safeLimit = Math.max(0, Number(limit) || 0);
  if (safeLimit === 0) return [];
  const safeDelayHours = Math.max(0, Number(observationDelayHours) || 0);

  return db.prepare(`
    SELECT
      url,
      discovered_at,
      (discovered_at + @delayHours * 3600000) AS due_at
    FROM seen_urls
    WHERE source_id = @sourceId
      ${pageId ? 'AND page_id = @pageId' : ''}
      AND status = 'observing'
      AND (discovered_at + @delayHours * 3600000) <= @now
      AND NOT EXISTS (
        SELECT 1
        FROM posts p
        WHERE p.url = seen_urls.url
          AND p.analysis_status IN ('completed', 'legacy')
      )
    ORDER BY discovered_at DESC, url ASC
    LIMIT @limit
  `).all({
    sourceId,
    pageId: pageId ? Number(pageId) : null,
    delayHours: safeDelayHours,
    now: nowTimestamp(),
    limit: safeLimit,
  });
}

function getDueObservedUrlsOutsidePageIds(sourceId, limit, observationDelayHours = 24, pageIds = []) {
  const safeLimit = Math.max(0, Number(limit) || 0);
  if (safeLimit === 0) return [];
  const safeDelayHours = Math.max(0, Number(observationDelayHours) || 0);
  const normalizedPageIds = Array.isArray(pageIds)
    ? [...new Set(pageIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))]
    : [];
  const pageFilter = normalizedPageIds.length > 0
    ? `AND (page_id IS NULL OR page_id NOT IN (${normalizedPageIds.map(() => '?').join(', ')}))`
    : '';

  return db.prepare(`
    SELECT
      url,
      page_id,
      discovered_at,
      (discovered_at + ? * 3600000) AS due_at
    FROM seen_urls
    WHERE source_id = ?
      ${pageFilter}
      AND status = 'observing'
      AND (discovered_at + ? * 3600000) <= ?
      AND NOT EXISTS (
        SELECT 1
        FROM posts p
        WHERE p.url = seen_urls.url
          AND p.analysis_status IN ('completed', 'legacy')
      )
    ORDER BY discovered_at DESC, url ASC
    LIMIT ?
  `).all(
    safeDelayHours,
    sourceId,
    ...normalizedPageIds,
    safeDelayHours,
    nowTimestamp(),
    safeLimit,
  );
}

function markObservedUrlDone(url) {
  return db.prepare(`
    UPDATE seen_urls
    SET status = 'processed', processed_at = ?, last_error = NULL
    WHERE url = ?
  `).run(nowTimestamp(), url);
}

function markObservedUrlRetry(url, error) {
  return db.prepare(`
    UPDATE seen_urls
    SET status = 'observing',
        processed_at = NULL,
        terminal_reason = NULL,
        last_error = ?
    WHERE url = ?
  `).run(String(error || '').slice(0, 500), String(url || ''));
}

function getPageCollectedUrls(pageId, page = 1, pageSize = 20, urlKeyword = '') {
  const crawlPage = getCrawlPageById(pageId);
  if (!crawlPage) return null;
  return getSourceCollectedUrls(crawlPage.source_id, page, pageSize, urlKeyword, crawlPage.id);
}

function markObservedUrlAnalyzeAttempt(url) {
  return db.prepare(`
    UPDATE seen_urls
    SET analyze_attempts = COALESCE(analyze_attempts, 0) + 1
    WHERE url = ?
  `).run(String(url || ''));
}

function markObservedUrlCleanEmpty(url, message, maxRetries = 3) {
  const row = db.prepare(`
    SELECT COALESCE(clean_empty_attempts, 0) AS attempts
    FROM seen_urls
    WHERE url = ?
  `).get(String(url || ''));
  if (!row) {
    return { attempts: 0, terminated: false };
  }

  const attempts = Number(row.attempts || 0) + 1;
  const shouldTerminate = attempts >= Math.max(1, Number(maxRetries) || 3);
  if (shouldTerminate) {
    db.prepare(`
      UPDATE seen_urls
      SET status = 'terminated',
          processed_at = ?,
          clean_empty_attempts = ?,
          terminal_reason = 'clean_empty',
          last_error = ?
      WHERE url = ?
    `).run(nowTimestamp(), attempts, String(message || '').slice(0, 500), String(url || ''));
  } else {
    db.prepare(`
      UPDATE seen_urls
      SET status = 'observing',
          processed_at = NULL,
          clean_empty_attempts = ?,
          terminal_reason = NULL,
          last_error = ?
      WHERE url = ?
    `).run(attempts, String(message || '').slice(0, 500), String(url || ''));
  }

  return { attempts, terminated: shouldTerminate };
}

function recoverObservedUrl(sourceId, url, pageId = null) {
  return db.prepare(`
    UPDATE seen_urls
    SET source_id = COALESCE(source_id, ?),
        page_id = COALESCE(page_id, ?),
        status = 'observing',
        processed_at = NULL,
        terminal_reason = NULL,
        clean_empty_attempts = 0,
        last_error = ''
    WHERE url = ?
      ${pageId ? 'AND page_id = ?' : ''}
  `).run(...(pageId ? [sourceId, pageId, String(url || ''), pageId] : [sourceId, pageId, String(url || '')]));
}

function deleteObservedUrl(sourceId, url, pageId = null) {
  return db.prepare(`
    DELETE FROM seen_urls
    WHERE source_id = ?
      ${pageId ? 'AND page_id = ?' : ''}
      AND url = ?
      AND status = 'observing'
      AND post_id IS NULL
  `).run(...(pageId ? [sourceId, pageId, url] : [sourceId, url]));
}

function markUrlsSeen(urls, sourceId, pageId = null) {
  if (!Array.isArray(urls) || urls.length === 0) return;

  const stmt = db.prepare(`
    INSERT INTO seen_urls
      (url, source_id, page_id, seen_at, status, discovered_at, processed_at)
    VALUES
      (?, ?, ?, ?, 'processed', ?, ?)
    ON CONFLICT(url) DO UPDATE SET
      source_id = COALESCE(seen_urls.source_id, excluded.source_id),
      page_id = COALESCE(seen_urls.page_id, excluded.page_id),
      status = 'processed',
      processed_at = COALESCE(seen_urls.processed_at, excluded.processed_at),
      last_error = NULL
  `);
  const insertMany = db.transaction((items) => {
    for (const url of items) {
      const now = nowTimestamp();
      stmt.run(url, sourceId, pageId, now, now, now);
    }
  });

  insertMany(urls);
}

function markSeenUrlPost(url, postId) {
  return db.prepare(`
    UPDATE seen_urls
    SET post_id = ?, status = 'processed', processed_at = COALESCE(processed_at, ?), last_error = NULL
    WHERE url = ?
  `).run(postId, nowTimestamp(), url);
}

function postExists(url) {
  const row = db.prepare('SELECT 1 FROM posts WHERE url = ?').get(url);
  return Boolean(row);
}

function addPost(sourceId, url, title, isValuable, analysisStatus = 'legacy', markSeen = true) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO posts
      (source_id, url, title, is_valuable, analysis_status)
    VALUES
      (?, ?, ?, ?, ?)
  `);

  stmt.run(
    sourceId,
    url,
    title,
    isValuable ? 1 : 0,
    String(analysisStatus || 'legacy'),
  );

  const post = db.prepare('SELECT * FROM posts WHERE url = ?').get(url);
  if (post?.id && markSeen) {
    markSeenUrlPost(url, post.id);
  }
  return post;
}

function addOpportunity(opportunity) {
  const stmt = db.prepare(`
    INSERT INTO opportunities
      (
        title,
        origin_type,
        source_type,
        opportunity_type,
        target_user,
        pain_point,
        solution,
        existing_alternatives,
        where_to_find,
        why_now,
        evidence,
        business_model,
        traffic_channel,
        required_skills,
        required_capital,
        market_stage,
        china_advantage,
        solo_score,
        sales_dependency,
        automation_potential,
        asset_potential,
        competition_risk,
        speed_to_money,
        overall_score,
        score_version, payment_evidence_level, payment_evidence_quote,
        demand_brief,
        risk_points,
        next_validation_steps,
        experiment_plan,
        manual_notes,
        ai_endpoint_index,
        ai_base_url_host,
        ai_provider,
        ai_model,
        ai_thinking_type,
        label
      )
    VALUES
      (
        @title,
        @origin_type,
        @source_type,
        @opportunity_type,
        @target_user,
        @pain_point,
        @solution,
        @existing_alternatives,
        @where_to_find,
        @why_now,
        @evidence,
        @business_model,
        @traffic_channel,
        @required_skills,
        @required_capital,
        @market_stage,
        @china_advantage,
        @solo_score,
        @sales_dependency,
        @automation_potential,
        @asset_potential,
        @competition_risk,
        @speed_to_money,
        @overall_score,
        @score_version, @payment_evidence_level, @payment_evidence_quote,
        @demand_brief,
        @risk_points,
        @next_validation_steps,
        @experiment_plan,
        @manual_notes,
        @ai_endpoint_index,
        @ai_base_url_host,
        @ai_provider,
        @ai_model,
        @ai_thinking_type,
        @label
      )
  `);

  const info = stmt.run({
    title: String(opportunity.title || ''),
    // origin_type 默认走 system；手动新增接口会显式传 manual。
    origin_type: String(opportunity.origin_type || 'system'),
    source_type: String(opportunity.source_type || 'unknown'),
    opportunity_type: String(opportunity.opportunity_type || ''),
    target_user: String(opportunity.target_user || ''),
    pain_point: String(opportunity.pain_point || ''),
    solution: String(opportunity.solution || ''),
    existing_alternatives: String(opportunity.existing_alternatives || ''),
    where_to_find: String(opportunity.where_to_find || ''),
    why_now: String(opportunity.why_now || ''),
    evidence: String(opportunity.evidence || ''),
    business_model: String(opportunity.business_model || ''),
    traffic_channel: String(opportunity.traffic_channel || ''),
    required_skills: JSON.stringify(Array.isArray(opportunity.required_skills) ? opportunity.required_skills : []),
    required_capital: String(opportunity.required_capital || ''),
    market_stage: String(opportunity.market_stage || 'unknown'),
    china_advantage: String(opportunity.china_advantage || ''),
    solo_score: nullableClampedScore(opportunity.solo_score),
    sales_dependency: nullableClampedScore(opportunity.sales_dependency),
    automation_potential: nullableClampedScore(opportunity.automation_potential),
    asset_potential: nullableClampedScore(opportunity.asset_potential),
    competition_risk: nullableClampedScore(opportunity.competition_risk),
    speed_to_money: nullableClampedScore(opportunity.speed_to_money),
    overall_score: nullableNumber(opportunity.overall_score),
    score_version: opportunity.score_version ?? null,
    demand_brief: opportunity.demand_brief ? JSON.stringify(opportunity.demand_brief) : null,
    payment_evidence_level: opportunity.payment_evidence_level ?? null,
    payment_evidence_quote: opportunity.payment_evidence_quote ?? null,
    risk_points: String(opportunity.risk_points || ''),
    next_validation_steps: JSON.stringify(Array.isArray(opportunity.next_validation_steps) ? opportunity.next_validation_steps : []),
    experiment_plan: opportunity.experiment_plan ? JSON.stringify(opportunity.experiment_plan) : null,
    manual_notes: String(opportunity.manual_notes || ''),
    ai_endpoint_index: nullableNumber(opportunity.ai_endpoint_index, true),
    ai_base_url_host: String(opportunity.ai_base_url_host || ''),
    ai_provider: String(opportunity.ai_provider || ''),
    ai_model: String(opportunity.ai_model || ''),
    ai_thinking_type: String(opportunity.ai_thinking_type || ''),
    label: String(opportunity.label || 'pending'),
  });

  return Number(info.lastInsertRowid);
}

// A digest can be superseded by a later opportunity, e.g. from manual synthesis.
function noLinkedOpportunity(postIdSql) {
  return `NOT EXISTS (SELECT 1 FROM post_opportunities po WHERE po.post_id = ${postIdSql})
    AND NOT EXISTS (SELECT 1 FROM post_ai_opportunity_results r WHERE r.post_id = ${postIdSql}
      AND r.result_status = 'accepted' AND r.opportunity_id IS NOT NULL)`;
}

function addPostDigest(postId, { category, summary, quote }) {
  return db.prepare(`
    INSERT INTO post_digests (post_id, category, summary, quote, created_at)
    SELECT @postId, @category, @summary, @quote, @createdAt
    WHERE ${noLinkedOpportunity('@postId')}
    ON CONFLICT(post_id) DO NOTHING
  `).run({ postId, category, summary, quote, createdAt: nowTimestamp() }).changes > 0;
}

function listPostDigests(status, page) {
  const pageSize = 20;
  const filter = `WHERE post_digests.status = @status AND ${noLinkedOpportunity('post_digests.post_id')}`;
  const total = db.prepare(`SELECT COUNT(*) AS count FROM post_digests ${filter}`).get({ status }).count;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, totalPages);
  const items = db.prepare(`
    SELECT post_digests.*, p.title, p.url, s.name AS source_name
    FROM post_digests JOIN posts p ON p.id = post_digests.post_id LEFT JOIN sources s ON s.id = p.source_id
    ${filter}
    ORDER BY post_digests.created_at DESC, post_digests.post_id DESC
    LIMIT @pageSize OFFSET @offset
  `).all({ status, pageSize, offset: (currentPage - 1) * pageSize });
  return { items, total, page: currentPage, pageSize, totalPages };
}

function updatePostDigestStatus(postId, status) {
  return db.prepare(`UPDATE post_digests SET status = ? WHERE post_id = ? AND ${noLinkedOpportunity('post_digests.post_id')}`)
    .run(status, postId).changes > 0;
}

function addPostOpportunity(postId, opportunityId) {
  return db
    .prepare('INSERT OR IGNORE INTO post_opportunities (post_id, opportunity_id) VALUES (?, ?)')
    .run(postId, opportunityId);
}

function addOpportunityVector(opportunityId, vectorArray, model = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2') {
  return db
    .prepare(`
      INSERT OR REPLACE INTO opportunity_vectors
        (opportunity_id, vector, model)
      VALUES
        (?, ?, ?)
    `)
    .run(opportunityId, JSON.stringify(vectorArray), model);
}

function getOpportunityVector(id) {
  const row = db.prepare('SELECT vector FROM opportunity_vectors WHERE opportunity_id = ?').get(id);
  return row ? decodeSignalVector(row).vector : null;
}

function getBlacklistBuyerSignals(id) {
  return db.prepare(`WITH cluster_anchors AS (
    SELECT anchor FROM signal_clusters WHERE opportunity_id = @id
  ), candidates AS (
    SELECT signal_id FROM opportunity_signals WHERE opportunity_id = @id
    UNION SELECT anchor FROM cluster_anchors
  )
  SELECT s.id, s.post_id, s.type, s.side, s.severity, s.role, s.task, s.tried,
    s.id IN (SELECT anchor FROM cluster_anchors) AS cluster_anchor,
    COALESCE(v.vector, s.vector) AS vector
    FROM candidates c JOIN post_signals s ON s.id = c.signal_id
    LEFT JOIN signal_reference_vectors v ON v.signal_id = s.id
    WHERE s.side = 'buyer' ORDER BY s.id`).all({ id }).map(decodeSignalVector);
}

function blacklistOpportunity(id, reason, tag, signalVectors, opportunityVector, taskVector = null) {
  return db.transaction(() => {
    const opportunity = db.prepare('SELECT title FROM opportunities WHERE id = ?').get(id);
    if (!opportunity) return false;
    updateOpportunityLabel(id, 'rejected', reason, tag);
    db.prepare(`INSERT INTO opportunity_blacklist
      (opportunity_id, title, blocked_at, signal_vectors, opportunity_vector, task_vector_v1) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(opportunity_id) DO UPDATE SET title = excluded.title,
        blocked_at = CASE WHEN enabled = 0 THEN excluded.blocked_at ELSE blocked_at END,
        enabled = 1,
        signal_vectors = CASE WHEN excluded.signal_vectors = '[]' THEN signal_vectors ELSE excluded.signal_vectors END,
        opportunity_vector = COALESCE(excluded.opportunity_vector, opportunity_vector),
        task_vector_v1 = COALESCE(excluded.task_vector_v1, task_vector_v1)`)
      .run(id, opportunity.title, Date.now(), JSON.stringify(signalVectors),
        opportunityVector ? JSON.stringify(opportunityVector) : null, taskVector ? JSON.stringify(taskVector) : null);
    return true;
  }).immediate();
}

function listOpportunityBlacklist() {
  return db.prepare(`SELECT opportunity_id, title, blocked_at, enabled, hit_count, last_hit_at, task_vector_v1 IS NULL AS legacy_matching
    FROM opportunity_blacklist ORDER BY enabled DESC, blocked_at DESC, opportunity_id DESC`).all();
}

function hasActiveLegacyOpportunityBlacklist() {
  return Boolean(db.prepare('SELECT 1 FROM opportunity_blacklist WHERE enabled = 1 AND task_vector_v1 IS NULL LIMIT 1').get());
}

function getActiveOpportunityBlacklist() {
  return db.prepare(`SELECT opportunity_id, blocked_at, signal_vectors, opportunity_vector, task_vector_v1
    FROM opportunity_blacklist WHERE enabled = 1 ORDER BY opportunity_id`).all();
}

function revokeOpportunityBlacklist(id) {
  return db.prepare('UPDATE opportunity_blacklist SET enabled = 0 WHERE opportunity_id = ?').run(id).changes > 0;
}

function saveBlacklistTaskVector(entry, vector) {
  db.prepare(`UPDATE opportunity_blacklist SET task_vector_v1 = ? WHERE opportunity_id = ? AND enabled = 1
    AND task_vector_v1 IS NULL AND blocked_at = ? AND signal_vectors = ? AND opportunity_vector IS ?`)
    .run(JSON.stringify(vector), entry.opportunity_id, entry.blocked_at, entry.signal_vectors, entry.opportunity_vector);
}

const BLACKLIST_HIT_RETENTION = 1000;

function listOpportunityBlacklistHits(opportunityId = null) {
  const where = opportunityId == null ? '' : 'WHERE h.opportunity_id = ?';
  return db.prepare(`SELECT h.*, b.title AS blacklist_title, b.enabled FROM opportunity_blacklist_hits h
    JOIN opportunity_blacklist b ON b.opportunity_id = h.opportunity_id ${where} ORDER BY h.id DESC LIMIT 20`)
    .all(...(opportunityId == null ? [] : [opportunityId]));
}

function recordOpportunityBlacklistHit({ opportunityId, similarity }, post, stage) {
  return db.transaction(() => {
    const now = Date.now();
    const result = db.prepare(`UPDATE opportunity_blacklist SET hit_count = hit_count + 1, last_hit_at = ?
      WHERE opportunity_id = ? AND enabled = 1`).run(now, opportunityId);
    if (!result.changes) return false;
    db.prepare(`INSERT INTO opportunity_blacklist_hits (opportunity_id, post_id, post_title, post_url, stage, similarity, hit_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(opportunityId, post.id, post.title ?? '', post.url, stage, similarity, now);
    db.prepare(`DELETE FROM opportunity_blacklist_hits WHERE id <= (
      SELECT id FROM opportunity_blacklist_hits ORDER BY id DESC LIMIT 1 OFFSET ?
    )`).run(BLACKLIST_HIT_RETENTION);
    return true;
  }).immediate();
}

function getAllOpportunityVectors(scoreVersion, demandGrade) {
  const rows = db
    .prepare(`
      SELECT opportunity_id, vector
      FROM opportunity_vectors JOIN opportunities ON opportunities.id = opportunity_id
      WHERE (CASE WHEN score_version IN (3, 4) THEN score_version ELSE 0 END) = ?
        AND (? IS NULL OR json_extract(demand_brief, '$.grade') = ?)
      ORDER BY opportunity_id ASC
    `)
    .all([3, 4].includes(scoreVersion) ? scoreVersion : 0, demandGrade ?? null, demandGrade ?? null);

  return rows
    .map((row) => {
      try {
        return {
          directionId: row.opportunity_id,
          opportunityId: row.opportunity_id,
          vector: JSON.parse(row.vector),
        };
      } catch (err) {
        console.error('[向量] 机会向量解析失败:', row.opportunity_id, err.message);
        return null;
      }
    })
    .filter(Boolean);
}

function parseJsonArray(value) {
  try {
    const parsed = value ? JSON.parse(value) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return value ? [value] : [];
  }
}

function parseExperimentPlan(value) {
  try {
    return normalizeExperiment(JSON.parse(value));
  } catch {
    return null;
  }
}

function parseOpportunity(row) {
  if (!row) return row;

  return {
    ...row,
    demand_brief: row.demand_brief ? JSON.parse(row.demand_brief) : null,
    existing_alternatives: row.existing_alternatives || '',
    where_to_find: row.where_to_find || '',
    required_skills: parseJsonArray(row.required_skills),
    next_validation_steps: parseJsonArray(row.next_validation_steps),
    experiment_plan: parseExperimentPlan(row.experiment_plan),
  };
}

function nullableClampedScore(value) {
  const number = nullableNumber(value);
  return number === null ? null : Math.max(0, Math.min(10, number));
}

function getOpportunities(filters = {}) {
  const safePage = Math.max(1, Number(filters.page) || 1);
  const safePageSize = Math.min(100, Math.max(1, Number(filters.pageSize) || 20));
  const offset = (safePage - 1) * safePageSize;
  const where = [];
  const params = {
    limit: safePageSize,
    offset,
  };
  const hasCurrentScore = '(score_version IS 3 OR score_version IS 4 OR (score_version IS 2 AND COALESCE(payment_evidence_level, 0) IN (1, 2)))';
  // Manual opportunities belong in the current inbox regardless of score.
  const isCurrentInbox = `(origin_type IS 'manual' OR ${hasCurrentScore})`;
  if (filters.scoreScope === 'current') where.push(isCurrentInbox);
  if (filters.scoreScope === 'history') where.push(`NOT ${isCurrentInbox}`);

  if (filters.titleKeyword) {
    const keyword = String(filters.titleKeyword)
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');
    where.push("title LIKE @titleKeyword ESCAPE '\\'");
    params.titleKeyword = `%${keyword}%`;
  }
  if (filters.sourceType) {
    where.push('source_type = @sourceType');
    params.sourceType = String(filters.sourceType);
  }
  if (filters.originType) {
    where.push('origin_type = @originType');
    params.originType = String(filters.originType);
  }
  if (filters.opportunityType) {
    where.push('opportunity_type = @opportunityType');
    params.opportunityType = String(filters.opportunityType);
  }
  if (filters.label) {
    where.push('label = @label');
    params.label = String(filters.label);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  // Apply grade priority before paginating the current inbox.
  const gradeOrder = filters.scoreScope === 'current' ? `
    CASE json_extract(CASE WHEN score_version IN (3, 4) AND json_valid(demand_brief) THEN demand_brief END, '$.grade')
      WHEN 'A' THEN 2 WHEN 'B' THEN 1 ELSE 0 END DESC,` : '';
  const total = db
    .prepare(`SELECT COUNT(*) AS count FROM opportunities ${whereSql}`)
    .get(params).count;

  const rows = db
    .prepare(`
      SELECT
        id,
        title,
        origin_type,
        source_type,
        opportunity_type,
        target_user,
        pain_point,
        solution,
        existing_alternatives,
        where_to_find,
        why_now,
        evidence,
        business_model,
        traffic_channel,
        required_skills,
        required_capital,
        market_stage,
        china_advantage,
        solo_score,
        sales_dependency,
        automation_potential,
        asset_potential,
        competition_risk,
        speed_to_money,
        overall_score,
        score_version, payment_evidence_level, payment_evidence_quote,
        demand_brief,
        risk_points,
        next_validation_steps,
        experiment_plan,
        manual_notes,
        ai_endpoint_index,
        ai_base_url_host,
        ai_provider,
        ai_model,
        ai_thinking_type,
        label,
        created_at,
        CASE WHEN COALESCE(NULLIF(TRIM(rejection_reason), ''), '') = '' THEN 0 ELSE 1 END AS has_rejection_reason,
        (SELECT status FROM opportunity_experiments WHERE opportunity_id = opportunities.id) AS experiment_status,
        SUBSTR(COALESCE(rejection_reason, ''), 1, 120) AS rejection_reason_preview
      FROM opportunities
      ${whereSql}
      ORDER BY (score_version IS 4 OR score_version IS 3 OR score_version IS 2) DESC, ${gradeOrder} overall_score DESC, created_at DESC, id DESC
      LIMIT @limit OFFSET @offset
    `)
    .all(params);

  const postCountStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM post_opportunities
    WHERE opportunity_id = ?
  `);

  const postsStmt = db.prepare(`
    SELECT
      p.id,
      p.url,
      p.title,
      p.crawled_at,
      s.id AS source_id,
      s.name AS source_name,
      s.url AS source_url
    FROM post_opportunities po
    JOIN posts p ON p.id = po.post_id
    LEFT JOIN sources s ON s.id = p.source_id
    WHERE po.opportunity_id = ?
    ORDER BY p.crawled_at DESC, p.id DESC
    LIMIT 3
  `);

  const items = rows.map((row) => ({
    ...parseOpportunity(row),
    post_count: postCountStmt.get(row.id).count,
    posts: postsStmt.all(row.id),
    discovered_by_apis: getOpportunityDiscoveryApis(row.id),
  }));

  return {
    items,
    total,
    page: safePage,
    pageSize: safePageSize,
    totalPages: Math.max(1, Math.ceil(total / safePageSize)),
  };
}

function updateOpportunityNotes(id, notes) {
  return db.prepare('UPDATE opportunities SET manual_notes = ? WHERE id = ?').run(notes, id).changes > 0;
}

function updateOpportunityLabel(id, label, reason, tag = 'other') {
  if (reason === undefined) {
    return db
      .prepare('UPDATE opportunities SET label = ? WHERE id = ?')
      .run(label, id);
  }

  return db
    .prepare('UPDATE opportunities SET label = ?, rejection_reason = ?, rejection_tag = ?, rejected_at = ? WHERE id = ?')
    .run(label, String(reason || ''), tag, Date.now(), id);
}

function nullableNumber(value, integerOnly = false) {
  // SQLite 日志字段中 null 表示“不适用/没有结果”；不能让 Number(null) 把它污染成 0。
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return integerOnly && !Number.isInteger(number) ? null : number;
}

function addAiRequestLog(log) {
  // 设计目标：无论AI成功、无价值、还是报错，都写一条日志，保证“每次请求可追踪”。
  // 兼容策略：
  // - 新字段缺失时自动写空值/NULL，避免老调用方被破坏；
  // - 所有文本字段都做 String() 归一，减少上游类型抖动导致的入库失败。
  // log: 上层传入的 AI 请求日志对象（字段允许部分缺省）。
  return db.prepare(`
    INSERT INTO ai_request_logs
      (
        source_id,
        post_id,
        endpoint_id,
        analysis_id,
        post_url,
        post_title,
        ai_endpoint_index,
        ai_base_url_host,
        ai_provider,
        ai_model,
        ai_thinking_type,
        request_type,
        is_valuable,
        error_message,
        status,
        duration_ms,
        opportunity_count
      )
    VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    // source_id: 采集源 ID，无法解析为数字时落 NULL。
    nullableNumber(log.source_id, true),
    nullableNumber(log.post_id, true),
    String(log.endpoint_id || ''),
    nullableNumber(log.analysis_id, true),
    // post_url: 本次分析帖子 URL。
    String(log.post_url || ''),
    // post_title: 本次分析帖子标题。
    String(log.post_title || ''),
    // ai_endpoint_index: 配置池中的下标，用于区分相同模型的不同接口。
    nullableNumber(log.ai_endpoint_index, true),
    // ai_base_url_host: 仅保存 API host，避免完整路径或查询参数泄露。
    String(log.ai_base_url_host || ''),
    // ai_provider: 提供方标识（deepseek/openai/...）。
    String(log.ai_provider || ''),
    // ai_model: 本次调用模型名。
    String(log.ai_model || ''),
    // ai_thinking_type: thinking 开关（enabled/disabled）。
    String(log.ai_thinking_type || ''),
    // request_type: analysis=正式分析，test=设置页检测。
    String(log.request_type || 'analysis'),
    // is_valuable: 三态值（1/0/null）。
    log.is_valuable === null || log.is_valuable === undefined ? null : (log.is_valuable ? 1 : 0),
    // error_message: 失败原因或空字符串。
    String(log.error_message || ''),
    // status: 统一状态码（success/ai_error/...）。
    String(log.status || ''),
    // duration_ms: 请求总耗时，非数值则置 NULL。
    nullableNumber(log.duration_ms),
    // opportunity_count: 方向数量，非数值则置 NULL。
    nullableNumber(log.opportunity_count),
  );
}

function getAiEndpointStats() {
  // 主指标仅统计正式分析；检测请求单独返回，不污染模型质量与耗时判断。
  return db.prepare(`
    SELECT
      ai_endpoint_index,
      ai_provider,
      ai_model,
      ai_thinking_type,
      ai_base_url_host,
      SUM(CASE WHEN request_type = 'analysis' THEN 1 ELSE 0 END) AS total_count,
      SUM(CASE WHEN request_type = 'analysis' AND status = 'success' THEN 1 ELSE 0 END) AS success_count,
      CASE
        WHEN SUM(CASE WHEN request_type = 'analysis' THEN 1 ELSE 0 END) = 0 THEN NULL
        ELSE ROUND(
          CAST(SUM(CASE WHEN request_type = 'analysis' AND status = 'success' THEN 1 ELSE 0 END) AS REAL) /
          SUM(CASE WHEN request_type = 'analysis' THEN 1 ELSE 0 END),
          4
        )
      END AS success_rate,
      SUM(CASE WHEN request_type = 'analysis' AND is_valuable = 1 THEN 1 ELSE 0 END) AS valuable_count,
      CASE
        WHEN SUM(CASE WHEN request_type = 'analysis' AND is_valuable IS NOT NULL THEN 1 ELSE 0 END) = 0 THEN NULL
        ELSE ROUND(
          CAST(SUM(CASE WHEN request_type = 'analysis' AND is_valuable = 1 THEN 1 ELSE 0 END) AS REAL) /
          SUM(CASE WHEN request_type = 'analysis' AND is_valuable IS NOT NULL THEN 1 ELSE 0 END),
          4
        )
      END AS valuable_rate,
      ROUND(AVG(CASE WHEN request_type = 'analysis' THEN duration_ms END), 2) AS avg_duration_ms,
      ROUND(AVG(CASE WHEN request_type = 'analysis' THEN opportunity_count END), 2) AS avg_opportunity_count,
      SUM(CASE WHEN request_type = 'analysis' AND status = 'parse_error' THEN 1 ELSE 0 END) AS parse_error_count,
      SUM(CASE WHEN request_type = 'analysis' AND status = 'format_error' THEN 1 ELSE 0 END) AS format_error_count,
      SUM(CASE WHEN request_type = 'analysis' AND status = 'empty_response' THEN 1 ELSE 0 END) AS empty_response_count,
      SUM(CASE WHEN request_type = 'analysis' AND status = 'ai_error' THEN 1 ELSE 0 END) AS ai_error_count,
      SUM(CASE WHEN request_type = 'analysis' AND status = 'timeout' THEN 1 ELSE 0 END) AS timeout_count,
      SUM(CASE WHEN request_type = 'analysis' AND status = 'config_error' THEN 1 ELSE 0 END) AS config_error_count,
      SUM(CASE WHEN request_type = 'test' THEN 1 ELSE 0 END) AS test_count,
      SUM(CASE WHEN request_type = 'test' AND status = 'success' THEN 1 ELSE 0 END) AS test_success_count,
      CASE
        WHEN SUM(CASE WHEN request_type = 'test' THEN 1 ELSE 0 END) = 0 THEN NULL
        ELSE ROUND(
          CAST(SUM(CASE WHEN request_type = 'test' AND status = 'success' THEN 1 ELSE 0 END) AS REAL) /
          SUM(CASE WHEN request_type = 'test' THEN 1 ELSE 0 END),
          4
        )
      END AS test_success_rate
    FROM ai_request_logs
    GROUP BY ai_endpoint_index, ai_provider, ai_model, ai_thinking_type, ai_base_url_host
    HAVING
      SUM(CASE WHEN request_type = 'analysis' THEN 1 ELSE 0 END) > 0
      OR SUM(CASE WHEN request_type = 'test' THEN 1 ELSE 0 END) > 0
    ORDER BY total_count DESC, success_rate DESC, valuable_rate DESC, avg_duration_ms ASC
  `).all();
}

function getOpportunityById(id) {
  return parseOpportunity(db.prepare('SELECT * FROM opportunities WHERE id = ?').get(id));
}

function getOpportunityDiscoveryApis(id) {
  return db.prepare(`
    SELECT DISTINCT r.endpoint_id, a.ai_provider, a.ai_model
    FROM post_ai_opportunity_results r
    JOIN post_ai_analyses a ON a.id = r.analysis_id
    WHERE r.opportunity_id = ?
    ORDER BY ai_provider, ai_model
  `).all(id);
}

// Older records may have analysis or signal provenance without a junction row.
const opportunityEvidencePosts = `
  WITH linked_posts AS (
    SELECT post_id FROM post_opportunities WHERE opportunity_id = @opportunityId
    UNION
    SELECT post_id FROM post_ai_opportunity_results WHERE opportunity_id = @opportunityId AND result_status = 'accepted'
    UNION
    SELECT s.post_id FROM opportunity_signals os JOIN post_signals s ON s.id = os.signal_id
    WHERE os.opportunity_id = @opportunityId
  )`;

function getOpportunityEvidenceCounts(opportunityId) {
  return db.prepare(`${opportunityEvidencePosts}
    SELECT COUNT(*) AS post_count, COUNT(DISTINCT p.source_id) AS source_count
    FROM linked_posts lp JOIN posts p ON p.id = lp.post_id
  `).get({ opportunityId });
}

function getOpportunityDetail(id) {
  const opportunity = getOpportunityById(id);
  if (!opportunity) return opportunity;
  const product_posts = db.prepare(`${opportunityEvidencePosts}
    SELECT p.id, p.url, p.title
    FROM linked_posts lp JOIN posts p ON p.id = lp.post_id LEFT JOIN sources s ON s.id = p.source_id
    WHERE @singlePost = 0 AND (s.source_type = 'product' OR EXISTS (
      SELECT 1 FROM opportunity_signals os JOIN post_signals ps ON ps.id = os.signal_id
      WHERE os.opportunity_id = @opportunityId AND ps.post_id = p.id AND ps.side = 'seller'
    )) ORDER BY p.crawled_at DESC, p.id DESC
  `).all({ opportunityId: id, singlePost: Number(opportunity.score_version === 4) });
  return { ...opportunity, ...getOpportunityEvidenceCounts(id), product_posts, discovered_by_apis: getOpportunityDiscoveryApis(id) };
}

function addOpportunityValidationLog(opportunityId, note, outcome = '') { db.prepare('INSERT INTO opportunity_validation_logs (opportunity_id, note, outcome) VALUES (?, ?, ?)').run(opportunityId, String(note || '').trim().slice(0, 5000), String(outcome || '').trim().slice(0, 1000)); return getOpportunityValidationLogs(opportunityId)[0]; }
function getOpportunityValidationLogs(opportunityId) { return db.prepare('SELECT * FROM opportunity_validation_logs WHERE opportunity_id = ? ORDER BY created_at DESC, id DESC LIMIT 50').all(opportunityId); }

function closeExperiment(id, status, note, now) {
  const result = db.prepare("UPDATE opportunity_experiments SET status = ?, closed_at = ? WHERE opportunity_id = ? AND status = 'active'").run(status, now, id);
  if (result.changes) db.prepare('INSERT INTO opportunity_validation_logs (opportunity_id, note, outcome, created_at) VALUES (?, ?, ?, ?)').run(id, note, status, now);
  return Boolean(result.changes);
}

function expireExperiments(now = Date.now()) {
  return db.transaction(() => {
    const due = db.prepare("SELECT opportunity_id FROM opportunity_experiments WHERE status = 'active' AND due_at <= ?").all(now);
    for (const row of due) closeExperiment(row.opportunity_id, 'expired', '实验到期，未记录结论。', now);
    return due.length;
  }).immediate();
}

function getExperiments(activeOnly = false, now = Date.now()) {
  expireExperiments(now);
  return db.prepare(`SELECT e.*, o.title FROM opportunity_experiments e JOIN opportunities o ON o.id = e.opportunity_id
    ${activeOnly ? "WHERE e.status = 'active'" : ''} ORDER BY e.due_at, e.opportunity_id`).all()
    .map((row) => ({ ...row, plan: parseExperimentPlan(row.plan) }));
}

function startExperiment(id, input, limit = 2, now = Date.now()) {
  expireExperiments(now);
  return db.transaction(() => {
    const opportunity = getOpportunityById(id);
    if (!opportunity) return 'opportunity_not_found';
    if (db.prepare('SELECT 1 FROM opportunity_experiments WHERE opportunity_id = ?').get(id)) return 'experiment_exists';
    const plan = normalizeExperiment(input ?? opportunity.experiment_plan);
    if (!plan) return 'invalid_experiment_plan';
    if (db.prepare("SELECT COUNT(*) AS count FROM opportunity_experiments WHERE status = 'active'").get().count >= limit) return 'experiment_limit';
    db.prepare("INSERT INTO opportunity_experiments (opportunity_id, plan, started_at, due_at, status) VALUES (?, ?, ?, ?, 'active')")
      .run(id, JSON.stringify(plan), now, now + plan.days * 86400000);
    return null;
  }).immediate();
}

function concludeExperiment(id, status, note, now = Date.now()) {
  if (!['passed', 'stopped'].includes(status) || typeof note !== 'string' || !note.trim()) return 'invalid_experiment_conclusion';
  expireExperiments(now);
  return db.transaction(() => closeExperiment(id, status, note.trim().slice(0, 5000), now) ? null : 'experiment_not_active').immediate();
}

function getOpportunityPosts(opportunityId, page = 1, pageSize = 20) {
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safePageSize;

  const { post_count: total, source_count } = getOpportunityEvidenceCounts(opportunityId);
  const singlePost = db.prepare('SELECT score_version FROM opportunities WHERE id = ?').get(opportunityId)?.score_version === 4;

  const items = db
    .prepare(`${opportunityEvidencePosts}
      SELECT
        p.id,
        p.url,
        p.title,
        p.is_valuable,
        p.crawled_at,
        p.source_id,
        s.name AS source_name,
        s.url AS source_url,
        s.source_type,
        EXISTS (SELECT 1 FROM opportunity_signals os JOIN post_signals ps ON ps.id = os.signal_id
          WHERE os.opportunity_id = @opportunityId AND ps.post_id = p.id AND ps.side = 'seller') AS has_seller
      FROM linked_posts lp
      JOIN posts p ON p.id = lp.post_id
      LEFT JOIN sources s ON s.id = p.source_id
      ORDER BY p.crawled_at DESC, p.id DESC
      LIMIT @limit OFFSET @offset
    `)
    .all({
      opportunityId,
      limit: safePageSize,
      offset,
    });

  const evidenceStmt = db.prepare(`
    SELECT quote FROM (
      SELECT quote, CASE type WHEN 'spend' THEN 1 WHEN 'paid_request' THEN 1
        WHEN 'pain' THEN 2 WHEN 'tool_dissatisfaction' THEN 2 WHEN 'workaround' THEN 2 ELSE 3 END AS priority,
        s.id AS sort_id
      FROM post_signals s WHERE post_id = @postId AND side = @side
      UNION ALL
      SELECT json_extract(CASE WHEN json_valid(direction_json) THEN direction_json END, '$.payment_evidence_quote'), 0, id
      FROM post_ai_opportunity_results
      WHERE @side = 'buyer' AND opportunity_id = @opportunityId AND post_id = @postId AND result_status = 'accepted'
        AND json_extract(CASE WHEN json_valid(direction_json) THEN direction_json END, '$.payment_evidence_level') IN (1, 2)
    ) WHERE typeof(quote) = 'text' AND trim(quote) <> ''
    GROUP BY quote ORDER BY MIN(priority), MIN(sort_id) LIMIT 2
  `);
  for (const post of items) {
    const side = !singlePost && (post.has_seller || post.source_type === 'product') ? 'seller' : 'buyer';
    post.evidence_quotes = evidenceStmt.all({ opportunityId, postId: post.id, side }).map(({ quote }) => {
      const chars = Array.from(quote);
      return chars.length > 180 ? `${chars.slice(0, 179).join('')}…` : quote;
    });
    post.evidence_role = side === 'seller' ? 'product'
      : post.evidence_quotes.length ? 'demand' : null;
  }
  return {
    items,
    total,
    source_count,
    page: safePage,
    pageSize: safePageSize,
    totalPages: Math.max(1, Math.ceil(total / safePageSize)),
  };
}

function addHardRejectRule(keyword, description) {
  const stmt = db.prepare(`
    INSERT INTO hard_reject_rules
      (keyword, description)
    VALUES
      (?, ?)
  `);
  return stmt.run(keyword, description);
}

function getHardRejectRules() {
  return db
    .prepare('SELECT * FROM hard_reject_rules ORDER BY created_at DESC, id DESC')
    .all();
}

function getActiveHardRejectRules() {
  return db
    .prepare('SELECT * FROM hard_reject_rules WHERE is_active = 1 ORDER BY created_at DESC, id DESC')
    .all();
}

function toggleHardRejectRule(id, isActive) {
  return db.prepare('UPDATE hard_reject_rules SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, id);
}

function deleteHardRejectRule(id) {
  return db.prepare('DELETE FROM hard_reject_rules WHERE id = ?').run(id);
}

function getExperimentStats() {
  expireExperiments();
  const groups = db.prepare(`
    WITH attribution AS (
      SELECT 'source' AS dimension, CAST(s.id AS TEXT) AS key, s.name AS name, po.opportunity_id
      FROM post_opportunities po JOIN posts p ON p.id = po.post_id JOIN sources s ON s.id = p.source_id
      UNION
      SELECT 'source_type', o.source_type, o.source_type, o.id FROM opportunities o
      WHERE NULLIF(o.source_type, '') IS NOT NULL
      UNION
      SELECT 'source_type', json_extract(r.direction_json, '$.source_type'), json_extract(r.direction_json, '$.source_type'), r.opportunity_id
      FROM post_ai_opportunity_results r WHERE r.result_status = 'accepted' AND r.opportunity_id IS NOT NULL
      UNION
      SELECT 'model', o.ai_model, o.ai_model, o.id FROM opportunities o WHERE NULLIF(o.ai_model, '') IS NOT NULL
      UNION
      SELECT 'model', a.ai_model, a.ai_model, r.opportunity_id FROM post_ai_opportunity_results r
      JOIN post_ai_analyses a ON a.id = r.analysis_id WHERE r.result_status = 'accepted' AND r.opportunity_id IS NOT NULL
    )
    SELECT dimension, key, name, COUNT(*) AS opportunities, COUNT(e.opportunity_id) AS started,
      COUNT(CASE WHEN e.status = 'passed' THEN 1 END) AS passed,
      COUNT(CASE WHEN e.status = 'stopped' THEN 1 END) AS stopped,
      COUNT(CASE WHEN e.status = 'expired' THEN 1 END) AS expired
    FROM attribution a LEFT JOIN opportunity_experiments e ON e.opportunity_id = a.opportunity_id
    WHERE NULLIF(a.key, '') IS NOT NULL GROUP BY dimension, key, name ORDER BY dimension, opportunities DESC, name
  `).all();
  const metric = (count, total) => ({ count, total, rate: total >= 5 ? count / total : null });
  return groups.map(({ started, passed, stopped, opportunities, ...group }) => ({
    ...group, conversion: metric(started, opportunities), pass: metric(passed, passed + stopped), stop: metric(stopped, passed + stopped),
  }));
}

function getStats() {
  const totalPosts = db.prepare('SELECT COUNT(*) AS count FROM posts').get().count;
  const totalOpportunities = db.prepare('SELECT COUNT(*) AS count FROM opportunities').get().count;
  const labelRows = db
    .prepare('SELECT label, COUNT(*) AS count FROM opportunities GROUP BY label')
    .all();

  const stats = {
    totalPosts,
    totalOpportunities,
    pending: 0,
    focus: 0,
    consider: 0,
    later: 0,
    ai_rejected: 0,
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

function addUrlReplaceRule(sourceId, pattern, replacement, description) {
  const stmt = db.prepare(`
    INSERT INTO url_replace_rules
      (source_id, pattern, replacement, description)
    VALUES
      (?, ?, ?, ?)
  `);
  return stmt.run(sourceId, pattern, replacement, description);
}

function getUrlReplaceRules(sourceId) {
  return db
    .prepare('SELECT * FROM url_replace_rules WHERE source_id = ? ORDER BY created_at ASC, id ASC')
    .all(sourceId);
}

function getUrlReplaceRuleById(id) {
  return db.prepare('SELECT * FROM url_replace_rules WHERE id = ?').get(id);
}

function toggleUrlReplaceRule(id, isActive) {
  return db.prepare('UPDATE url_replace_rules SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, id);
}

function deleteUrlReplaceRule(id) {
  return db.prepare('DELETE FROM url_replace_rules WHERE id = ?').run(id);
}

function addCleanRule(sourceId, ruleType, pattern, description) {
  const stmt = db.prepare(`
    INSERT INTO content_clean_rules
      (source_id, rule_type, pattern, description)
    VALUES
      (?, ?, ?, ?)
  `);
  const result = stmt.run(sourceId, ruleType, pattern, description);
  return db.prepare('SELECT * FROM content_clean_rules WHERE id = ?').get(result.lastInsertRowid);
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

function createRadarProject(data = {}) {
  const name = String(data.name || '').trim();
  if (!name) {
    throw new Error('radar project name is required');
  }

  const now = nowTimestamp();
  const info = db.prepare(`
    INSERT INTO radar_projects
      (name, description, object_type, is_active, created_at, updated_at, deleted_at)
    VALUES
      (?, ?, ?, ?, ?, ?, NULL)
  `).run(
    name,
    String(data.description || ''),
    String(data.object_type || data.objectType || 'item') || 'item',
    data.is_active === undefined ? 1 : (data.is_active ? 1 : 0),
    now,
    now,
  );

  return getRadarProject(info.lastInsertRowid);
}

function listRadarProjects() {
  return db.prepare(`
    SELECT *
    FROM radar_projects
    WHERE deleted_at IS NULL
    ORDER BY created_at DESC, id DESC
  `).all();
}

function getRadarProject(id) {
  return db
    .prepare('SELECT * FROM radar_projects WHERE id = ? AND deleted_at IS NULL')
    .get(Number(id));
}

function updateRadarProject(id, data = {}) {
  const projectId = Number(id);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('invalid radar project id');
  }

  const existing = getRadarProject(projectId);
  if (!existing) return null;

  const nextName = data.name === undefined ? existing.name : String(data.name || '').trim();
  if (!nextName) {
    throw new Error('radar project name is required');
  }

  db.prepare(`
    UPDATE radar_projects
    SET
      name = ?,
      description = ?,
      object_type = ?,
      is_active = ?,
      updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(
    nextName,
    data.description === undefined ? String(existing.description || '') : String(data.description || ''),
    data.object_type === undefined && data.objectType === undefined
      ? String(existing.object_type || 'item')
      : (String(data.object_type || data.objectType || 'item') || 'item'),
    data.is_active === undefined ? Number(existing.is_active || 0) : (data.is_active ? 1 : 0),
    nowTimestamp(),
    projectId,
  );

  return getRadarProject(projectId);
}

function softDeleteRadarProject(id) {
  const projectId = Number(id);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('invalid radar project id');
  }

  const deletedAt = nowTimestamp();
  const result = db.prepare(`
    UPDATE radar_projects
    SET deleted_at = ?, updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(deletedAt, deletedAt, projectId);

  return {
    ok: result.changes > 0,
    deletedAt: result.changes > 0 ? deletedAt : null,
  };
}

function clearRadarProjectCollectedData(id) {
  const projectId = Number(id);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('invalid radar project id');
  }

  const clearData = db.transaction((pid) => {
    const deletedObservations = db.prepare('DELETE FROM radar_observations WHERE project_id = ?').run(pid).changes;
    const deletedAliases = db.prepare('DELETE FROM radar_entity_aliases WHERE project_id = ?').run(pid).changes;
    const deletedRawItems = db.prepare('DELETE FROM radar_raw_items WHERE project_id = ?').run(pid).changes;
    const deletedRuns = db.prepare('DELETE FROM radar_runs WHERE project_id = ?').run(pid).changes;
    const deletedEntities = db.prepare('DELETE FROM radar_entities WHERE project_id = ?').run(pid).changes;

    return {
      deletedRuns,
      deletedRawItems,
      deletedEntities,
      deletedAliases,
      deletedObservations,
    };
  });

  return clearData(projectId);
}

function createRadarSource(data = {}) {
  const projectId = Number(data.project_id ?? data.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('radar source project_id is required');
  }

  const project = getRadarProject(projectId);
  if (!project) {
    throw new Error('radar project not found');
  }

  const name = String(data.name || '').trim();
  if (!name) {
    throw new Error('radar source name is required');
  }

  const now = nowTimestamp();
  const info = db.prepare(`
    INSERT INTO radar_sources
      (project_id, name, base_url, source_type, is_active, created_at, updated_at, deleted_at)
    VALUES
      (?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    projectId,
    name,
    String(data.base_url || data.baseUrl || ''),
    String(data.source_type || data.sourceType || 'website') || 'website',
    data.is_active === undefined ? 1 : (data.is_active ? 1 : 0),
    now,
    now,
  );

  return db.prepare('SELECT * FROM radar_sources WHERE id = ?').get(info.lastInsertRowid);
}

function listRadarSources(projectId) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  return db.prepare(`
    SELECT *
    FROM radar_sources
    WHERE project_id = ? AND deleted_at IS NULL
    ORDER BY created_at DESC, id DESC
  `).all(pid);
}

function listEnabledRadarSources(projectId) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  return db.prepare(`
    SELECT *
    FROM radar_sources
    WHERE project_id = ?
      AND deleted_at IS NULL
      AND is_active = 1
    ORDER BY created_at ASC, id ASC
  `).all(pid);
}

function updateRadarSource(id, data = {}) {
  const sourceId = Number(id);
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    throw new Error('invalid radar source id');
  }

  const existing = db
    .prepare('SELECT * FROM radar_sources WHERE id = ? AND deleted_at IS NULL')
    .get(sourceId);
  if (!existing) return null;

  const nextName = data.name === undefined ? existing.name : String(data.name || '').trim();
  if (!nextName) {
    throw new Error('radar source name is required');
  }

  db.prepare(`
    UPDATE radar_sources
    SET
      name = ?,
      base_url = ?,
      source_type = ?,
      is_active = ?,
      updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(
    nextName,
    data.base_url === undefined && data.baseUrl === undefined
      ? String(existing.base_url || '')
      : String(data.base_url || data.baseUrl || ''),
    data.source_type === undefined && data.sourceType === undefined
      ? String(existing.source_type || 'website')
      : (String(data.source_type || data.sourceType || 'website') || 'website'),
    data.is_active === undefined ? Number(existing.is_active || 0) : (data.is_active ? 1 : 0),
    nowTimestamp(),
    sourceId,
  );

  return db.prepare('SELECT * FROM radar_sources WHERE id = ?').get(sourceId);
}

function softDeleteRadarSource(id) {
  const sourceId = Number(id);
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    throw new Error('invalid radar source id');
  }

  const deletedAt = nowTimestamp();
  const result = db.prepare(`
    UPDATE radar_sources
    SET deleted_at = ?, updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(deletedAt, deletedAt, sourceId);

  return {
    ok: result.changes > 0,
    deletedAt: result.changes > 0 ? deletedAt : null,
  };
}

function createRadarPage(data = {}) {
  const projectId = Number(data.project_id ?? data.projectId);
  const sourceId = Number(data.source_id ?? data.sourceId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('radar page project_id is required');
  }
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    throw new Error('radar page source_id is required');
  }

  const source = db
    .prepare('SELECT * FROM radar_sources WHERE id = ? AND project_id = ? AND deleted_at IS NULL')
    .get(sourceId, projectId);
  if (!source) {
    throw new Error('radar source not found');
  }

  const name = String(data.name || '').trim();
  const url = String(data.url || '').trim();
  const paginationEnabled = data.pagination_enabled === undefined && data.paginationEnabled === undefined
    ? 0
    : (data.pagination_enabled || data.paginationEnabled ? 1 : 0);
  const urlTemplate = String(data.url_template ?? data.urlTemplate ?? '').trim();
  const pageStart = Math.max(1, Number(data.page_start ?? data.pageStart) || 1);
  const pageLimit = Math.min(100, Math.max(1, Number(data.page_limit ?? data.pageLimit) || 5));
  if (!name) throw new Error('radar page name is required');
  if (!url) throw new Error('radar page url is required');

  const now = nowTimestamp();
  const info = db.prepare(`
    INSERT INTO radar_pages
      (project_id, source_id, name, url, page_type, pagination_enabled, url_template, page_start, page_limit, is_active, created_at, updated_at, deleted_at)
    VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    projectId,
    sourceId,
    name,
    url,
    String(data.page_type || data.pageType || 'list') || 'list',
    paginationEnabled,
    urlTemplate,
    pageStart,
    pageLimit,
    data.is_active === undefined ? 1 : (data.is_active ? 1 : 0),
    now,
    now,
  );

  return db.prepare('SELECT * FROM radar_pages WHERE id = ?').get(info.lastInsertRowid);
}

function listRadarPages(projectId) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  return db.prepare(`
    SELECT
      p.*,
      s.name AS source_name
    FROM radar_pages p
    LEFT JOIN radar_sources s ON s.id = p.source_id
    WHERE p.project_id = ?
      AND p.deleted_at IS NULL
    ORDER BY p.created_at DESC, p.id DESC
  `).all(pid);
}

function listEnabledRadarPages(projectId) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  return db.prepare(`
    SELECT
      p.*,
      s.name AS source_name
    FROM radar_pages p
    JOIN radar_sources s ON s.id = p.source_id
    WHERE p.project_id = ?
      AND p.deleted_at IS NULL
      AND p.is_active = 1
      AND s.deleted_at IS NULL
      AND s.is_active = 1
    ORDER BY p.created_at ASC, p.id ASC
  `).all(pid);
}

function getRadarPageById(id) {
  const pageId = Number(id);
  if (!Number.isInteger(pageId) || pageId <= 0) {
    throw new Error('invalid radar page id');
  }

  return db
    .prepare('SELECT * FROM radar_pages WHERE id = ? AND deleted_at IS NULL')
    .get(pageId);
}

function updateRadarPage(id, data = {}) {
  const pageId = Number(id);
  if (!Number.isInteger(pageId) || pageId <= 0) {
    throw new Error('invalid radar page id');
  }

  const existing = db
    .prepare('SELECT * FROM radar_pages WHERE id = ? AND deleted_at IS NULL')
    .get(pageId);
  if (!existing) return null;

  const nextSourceId = data.source_id === undefined && data.sourceId === undefined
    ? Number(existing.source_id)
    : Number(data.source_id ?? data.sourceId);
  if (!Number.isInteger(nextSourceId) || nextSourceId <= 0) {
    throw new Error('radar page source_id is required');
  }

  const source = db
    .prepare('SELECT * FROM radar_sources WHERE id = ? AND project_id = ? AND deleted_at IS NULL')
    .get(nextSourceId, existing.project_id);
  if (!source) {
    throw new Error('radar source not found');
  }

  const nextName = data.name === undefined ? existing.name : String(data.name || '').trim();
  const nextUrl = data.url === undefined ? existing.url : String(data.url || '').trim();
  const nextPaginationEnabled = data.pagination_enabled === undefined && data.paginationEnabled === undefined
    ? Number(existing.pagination_enabled || 0)
    : (data.pagination_enabled || data.paginationEnabled ? 1 : 0);
  const nextUrlTemplate = data.url_template === undefined && data.urlTemplate === undefined
    ? String(existing.url_template || '')
    : String(data.url_template ?? data.urlTemplate ?? '').trim();
  const nextPageStart = data.page_start === undefined && data.pageStart === undefined
    ? Math.max(1, Number(existing.page_start) || 1)
    : Math.max(1, Number(data.page_start ?? data.pageStart) || 1);
  const nextPageLimit = data.page_limit === undefined && data.pageLimit === undefined
    ? Math.min(100, Math.max(1, Number(existing.page_limit) || 5))
    : Math.min(100, Math.max(1, Number(data.page_limit ?? data.pageLimit) || 5));
  if (!nextName) throw new Error('radar page name is required');
  if (!nextUrl) throw new Error('radar page url is required');

  db.prepare(`
    UPDATE radar_pages
    SET
      source_id = ?,
      name = ?,
      url = ?,
      page_type = ?,
      pagination_enabled = ?,
      url_template = ?,
      page_start = ?,
      page_limit = ?,
      is_active = ?,
      updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(
    nextSourceId,
    nextName,
    nextUrl,
    data.page_type === undefined && data.pageType === undefined
      ? String(existing.page_type || 'list')
      : (String(data.page_type || data.pageType || 'list') || 'list'),
    nextPaginationEnabled,
    nextUrlTemplate,
    nextPageStart,
    nextPageLimit,
    data.is_active === undefined ? Number(existing.is_active || 0) : (data.is_active ? 1 : 0),
    nowTimestamp(),
    pageId,
  );

  return db.prepare('SELECT * FROM radar_pages WHERE id = ?').get(pageId);
}

function softDeleteRadarPage(id) {
  const pageId = Number(id);
  if (!Number.isInteger(pageId) || pageId <= 0) {
    throw new Error('invalid radar page id');
  }

  const deletedAt = nowTimestamp();
  const result = db.prepare(`
    UPDATE radar_pages
    SET deleted_at = ?, updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(deletedAt, deletedAt, pageId);

  return {
    ok: result.changes > 0,
    deletedAt: result.changes > 0 ? deletedAt : null,
  };
}

function createRadarExtractRule(data = {}) {
  const pageId = Number(data.page_id ?? data.pageId);
  if (!Number.isInteger(pageId) || pageId <= 0) {
    throw new Error('radar extract rule page_id is required');
  }

  const providedProjectId = Number(data.project_id ?? data.projectId);
  const page = Number.isInteger(providedProjectId) && providedProjectId > 0
    ? db
      .prepare('SELECT * FROM radar_pages WHERE id = ? AND project_id = ? AND deleted_at IS NULL')
      .get(pageId, providedProjectId)
    : db
      .prepare('SELECT * FROM radar_pages WHERE id = ? AND deleted_at IS NULL')
      .get(pageId);
  if (!page) {
    throw new Error('radar page not found');
  }
  const projectId = Number(page.project_id);

  const selectorType = String(data.selector_type || data.selectorType || 'css').trim().toLowerCase() || 'css';
  if (!['css', 'xpath'].includes(selectorType)) {
    throw new Error('radar extract rule selector_type must be css or xpath');
  }
  const selectorText = String(data.selector_text || data.selectorText || '').trim();
  const itemSelector = String(data.item_selector || data.itemSelector || '').trim();
  if (!selectorText && !itemSelector) {
    throw new Error('radar extract rule item_selector is required');
  }

  const now = nowTimestamp();
  const info = db.prepare(`
    INSERT INTO radar_extract_rules
      (project_id, page_id, selector_type, selector_text, item_selector, name_selector, link_selector, attr_name, is_active, created_at, updated_at)
    VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    projectId,
    pageId,
    selectorType,
    selectorText,
    itemSelector,
    String(data.name_selector || data.nameSelector || ''),
    String(data.link_selector || data.linkSelector || ''),
    String(data.attr_name || data.attrName || ''),
    data.is_active === undefined ? 1 : (data.is_active ? 1 : 0),
    now,
    now,
  );

  return db.prepare('SELECT * FROM radar_extract_rules WHERE id = ?').get(info.lastInsertRowid);
}

function listRadarExtractRules(pageId) {
  const pid = Number(pageId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar page id');
  }

  return db.prepare(`
    SELECT *
    FROM radar_extract_rules
    WHERE page_id = ?
    ORDER BY created_at DESC, id DESC
  `).all(pid);
}

function getFirstActiveRadarExtractRuleByPageId(pageId) {
  const pid = Number(pageId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar page id');
  }

  return db.prepare(`
    SELECT *
    FROM radar_extract_rules
    WHERE page_id = ?
      AND is_active = 1
    ORDER BY created_at ASC, id ASC
    LIMIT 1
  `).get(pid);
}

function updateRadarExtractRule(id, data = {}) {
  const ruleId = Number(id);
  if (!Number.isInteger(ruleId) || ruleId <= 0) {
    throw new Error('invalid radar extract rule id');
  }

  const existing = db.prepare('SELECT * FROM radar_extract_rules WHERE id = ?').get(ruleId);
  if (!existing) return null;

  const page = db
    .prepare('SELECT * FROM radar_pages WHERE id = ? AND project_id = ? AND deleted_at IS NULL')
    .get(existing.page_id, existing.project_id);
  if (!page) {
    throw new Error('radar page not found');
  }

  const nextSelectorType = data.selector_type === undefined && data.selectorType === undefined
    ? String(existing.selector_type || 'css').trim().toLowerCase() || 'css'
    : String(data.selector_type || data.selectorType || 'css').trim().toLowerCase() || 'css';
  if (!['css', 'xpath'].includes(nextSelectorType)) {
    throw new Error('radar extract rule selector_type must be css or xpath');
  }
  const nextSelectorText = data.selector_text === undefined && data.selectorText === undefined
    ? String(existing.selector_text || '').trim()
    : String(data.selector_text || data.selectorText || '').trim();
  const nextItemSelector = data.item_selector === undefined && data.itemSelector === undefined
    ? String(existing.item_selector || '').trim()
    : String(data.item_selector || data.itemSelector || '').trim();
  if (!nextSelectorText && !nextItemSelector) {
    throw new Error('radar extract rule item_selector is required');
  }

  db.prepare(`
    UPDATE radar_extract_rules
    SET
      selector_type = ?,
      selector_text = ?,
      item_selector = ?,
      name_selector = ?,
      link_selector = ?,
      attr_name = ?,
      is_active = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    nextSelectorType,
    nextSelectorText,
    nextItemSelector,
    data.name_selector === undefined && data.nameSelector === undefined
      ? String(existing.name_selector || '')
      : String(data.name_selector || data.nameSelector || ''),
    data.link_selector === undefined && data.linkSelector === undefined
      ? String(existing.link_selector || '')
      : String(data.link_selector || data.linkSelector || ''),
    data.attr_name === undefined && data.attrName === undefined
      ? String(existing.attr_name || '')
      : String(data.attr_name || data.attrName || ''),
    data.is_active === undefined ? Number(existing.is_active || 0) : (data.is_active ? 1 : 0),
    nowTimestamp(),
    ruleId,
  );

  return db.prepare('SELECT * FROM radar_extract_rules WHERE id = ?').get(ruleId);
}

function deleteRadarExtractRule(id) {
  const ruleId = Number(id);
  if (!Number.isInteger(ruleId) || ruleId <= 0) {
    throw new Error('invalid radar extract rule id');
  }
  return db.prepare('DELETE FROM radar_extract_rules WHERE id = ?').run(ruleId);
}

function createRadarRun(projectId) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  const startedAt = nowTimestamp();
  const info = db.prepare(`
    INSERT INTO radar_runs
      (project_id, started_at, finished_at, status, total_pages, total_raw_items, new_raw_items, error_message)
    VALUES
      (?, ?, NULL, 'running', 0, 0, 0, '')
  `).run(pid, startedAt);

  return db.prepare('SELECT * FROM radar_runs WHERE id = ?').get(info.lastInsertRowid);
}

function updateRadarRun(id, data = {}) {
  const runId = Number(id);
  if (!Number.isInteger(runId) || runId <= 0) {
    throw new Error('invalid radar run id');
  }

  const existing = db.prepare('SELECT * FROM radar_runs WHERE id = ?').get(runId);
  if (!existing) return null;

  db.prepare(`
    UPDATE radar_runs
    SET
      finished_at = ?,
      status = ?,
      total_pages = ?,
      total_raw_items = ?,
      new_raw_items = ?,
      error_message = ?
    WHERE id = ?
  `).run(
    data.finished_at === undefined ? existing.finished_at : data.finished_at,
    data.status === undefined ? existing.status : String(data.status || existing.status),
    data.total_pages === undefined ? existing.total_pages : Number(data.total_pages || 0),
    data.total_raw_items === undefined ? existing.total_raw_items : Number(data.total_raw_items || 0),
    data.new_raw_items === undefined ? existing.new_raw_items : Number(data.new_raw_items || 0),
    data.error_message === undefined ? String(existing.error_message || '') : String(data.error_message || ''),
    runId,
  );

  return db.prepare('SELECT * FROM radar_runs WHERE id = ?').get(runId);
}

function getPostByUrl(url) {
  return db.prepare('SELECT * FROM posts WHERE url = ?').get(url);
}

function parsePostAiOpportunityResult(row) {
  return {
    ...row,
    direction: (() => {
      try { return JSON.parse(row.direction_json || '{}'); } catch (err) { return {}; }
    })(),
    matched_keywords: parseJsonArray(row.matched_keywords),
  };
}

function getPostComparisonDetail(postId) {
  const post = db.prepare(`
    SELECT p.*, s.name AS source_name
    FROM posts p
    LEFT JOIN sources s ON s.id = p.source_id
    WHERE p.id = ?
  `).get(postId);
  if (!post) return null;

  const analyses = db.prepare(`
    SELECT *
    FROM post_ai_analyses
    WHERE post_id = ?
    ORDER BY ai_provider, ai_model, id
  `).all(postId).map((analysis) => ({
    ...analysis,
    results: db.prepare(`
      SELECT
        r.*,
        o.title AS opportunity_title,
        o.overall_score,
        o.label AS opportunity_label,
        CASE
          WHEN o.id IS NULL THEN NULL
          WHEN o.label IS NOT NULL AND TRIM(o.label) <> '' THEN o.label
          WHEN COALESCE(NULLIF(TRIM(o.rejection_reason), ''), '') <> '' THEN 'rejected'
          ELSE 'pending'
        END AS opportunity_effective_label
      FROM post_ai_opportunity_results r
      LEFT JOIN opportunities o ON o.id = r.opportunity_id
      WHERE r.analysis_id = ?
      ORDER BY r.id
    `).all(analysis.id).map(parsePostAiOpportunityResult),
  }));

  return { ...post, analyses };
}

function getPostsComparison(filters = {}) {
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(filters.pageSize) || 20));
  const where = [];
  const params = { limit: pageSize, offset: (page - 1) * pageSize };

  if (filters.titleKeyword) {
    where.push('p.title LIKE @titleKeyword');
    params.titleKeyword = `%${String(filters.titleKeyword)}%`;
  }
  if (filters.sourceId) {
    where.push('p.source_id = @sourceId');
    params.sourceId = Number(filters.sourceId);
  }
  if (filters.endpointId) {
    where.push('EXISTS (SELECT 1 FROM post_ai_analyses ea WHERE ea.post_id = p.id AND ea.endpoint_id = @endpointId)');
    params.endpointId = String(filters.endpointId);
  }
  if (filters.resultStatus === 'valuable') {
    where.push('EXISTS (SELECT 1 FROM post_ai_analyses va WHERE va.post_id = p.id AND va.is_valuable = 1)');
  } else if (filters.resultStatus === 'pending_opportunity') {
    where.push(`
      EXISTS (
        SELECT 1
        FROM post_ai_opportunity_results r
        JOIN post_ai_analyses a ON a.id = r.analysis_id
        JOIN opportunities o ON o.id = r.opportunity_id
        WHERE a.post_id = p.id
          AND (
            (o.label IS NULL OR TRIM(o.label) = '' OR TRIM(o.label) = 'pending')
            AND COALESCE(NULLIF(TRIM(o.rejection_reason), ''), '') = ''
          )
      )
    `);
  } else if (filters.resultStatus === 'not_valuable') {
    where.push("p.analysis_status = 'completed' AND NOT EXISTS (SELECT 1 FROM post_ai_analyses va WHERE va.post_id = p.id AND va.is_valuable = 1)");
  } else if (filters.resultStatus === 'partial_failure') {
    where.push("EXISTS (SELECT 1 FROM post_ai_analyses fa WHERE fa.post_id = p.id AND fa.status <> 'success') AND EXISTS (SELECT 1 FROM post_ai_analyses sa WHERE sa.post_id = p.id AND sa.status = 'success')");
  } else if (filters.resultStatus === 'all_failed') {
    where.push("EXISTS (SELECT 1 FROM post_ai_analyses fa WHERE fa.post_id = p.id) AND NOT EXISTS (SELECT 1 FROM post_ai_analyses sa WHERE sa.post_id = p.id AND sa.status = 'success')");
  } else if (filters.resultStatus === 'legacy') {
    where.push("p.analysis_status = 'legacy'");
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS count FROM posts p ${whereSql}`).get(params).count;
  const items = db.prepare(`
    SELECT p.*, s.name AS source_name
    FROM posts p
    LEFT JOIN sources s ON s.id = p.source_id
    ${whereSql}
    ORDER BY p.crawled_at DESC, p.id DESC
    LIMIT @limit OFFSET @offset
  `).all(params).map((post) => ({
    ...post,
    analyses: db.prepare(`
      SELECT id, endpoint_id, ai_provider, ai_model, status, is_valuable, error_message,
        duration_ms, opportunity_count, hard_rejected_count
      FROM post_ai_analyses
      WHERE post_id = ?
      ORDER BY ai_provider, ai_model, id
    `).all(post.id),
  }));

  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

function updatePostAnalysisStatus(postId, analysisStatus, isValuable = undefined) {
  if (isValuable === undefined) {
    return db.prepare('UPDATE posts SET analysis_status = ? WHERE id = ?')
      .run(String(analysisStatus), postId);
  }
  return db.prepare('UPDATE posts SET analysis_status = ?, is_valuable = ? WHERE id = ?')
    .run(String(analysisStatus), isValuable ? 1 : 0, postId);
}

function hasSignalExtraction(postId) {
  return Boolean(db.prepare('SELECT 1 FROM post_signal_extractions WHERE post_id = ?').get(postId));
}

function claimPostSignalExtraction(postId) {
  return Boolean(db.prepare(`UPDATE posts SET analysis_status = 'signal_extracting' WHERE id = ?
    AND analysis_status IN ('pending', 'failed_retryable') AND NOT EXISTS (
      SELECT 1 FROM post_signal_extractions WHERE post_id = posts.id
    )`).run(postId).changes);
}

function startSignalExtractionRun() {
  return Number(db.prepare('INSERT INTO signal_extraction_runs DEFAULT VALUES').run().lastInsertRowid);
}

function finishSignalExtractionRun(id, failed) {
  db.prepare('UPDATE signal_extraction_runs SET finished_at = ?, failed = ? WHERE id = ? AND finished_at IS NULL').run(Date.now(), failed, id);
}

function getLatestSignalExtractionRun() {
  const run = db.prepare('SELECT * FROM signal_extraction_runs WHERE finished_at IS NOT NULL ORDER BY finished_at DESC, id DESC LIMIT 1').get();
  if (!run) return null;
  const counts = db.prepare(`SELECT COUNT(*) AS processed, COALESCE(SUM(e.discarded), 0) AS discarded,
    COALESCE(SUM((SELECT COUNT(*) FROM post_signals s WHERE s.post_id = e.post_id)), 0) AS retained
    FROM post_signal_extractions e WHERE e.run_id = ?`).get(run.id);
  return { finished_at: run.finished_at, failed: run.failed, ...counts };
}

function savePostSignals(postId, { model, discarded, signals }, runId = null) {
  return db.transaction(() => {
    if (!db.prepare('INSERT OR IGNORE INTO post_signal_extractions (post_id, model, discarded, run_id) VALUES (?, ?, ?, ?)').run(postId, model, discarded, runId).changes) return false;
    const insert = db.prepare('INSERT INTO post_signals (post_id, type, role, task, quote, alternative, side, severity, tried) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const row of signals) insert.run(postId, row.type, row.role, row.task, row.quote, row.alternative, row.side ?? 'buyer', row.severity ?? 0, row.tried ?? '');
    return true;
  }).immediate();
}

function getSignalCorpus(since, { postId = null, indexedBuyersOnly = false } = {}) {
  return db.prepare(`SELECT s.id, s.post_id, s.type, s.role, s.task, s.quote, s.alternative, s.side, s.severity, s.tried,
    COALESCE(v.vector, s.vector) AS vector, p.crawled_at, p.source_id, p.url, p.title, src.name AS source_name
    FROM post_signals s JOIN posts p ON p.id = s.post_id LEFT JOIN sources src ON src.id = p.source_id
    LEFT JOIN signal_reference_vectors v ON v.signal_id = s.id
    WHERE p.crawled_at >= @since ${postId == null ? '' : 'AND s.post_id = @postId'}
    ${indexedBuyersOnly ? "AND s.side = 'buyer' AND (v.vector IS NOT NULL OR s.vector IS NOT NULL)" : ''}
    ORDER BY s.id`).all({ since, postId }).map(decodeSignalVector);
}

function decodeSignalVector(row) {
  let vector;
  try { vector = JSON.parse(row.vector); } catch { /* Invalid older vector. */ }
  return { ...row, vector: Array.isArray(vector) && vector.length && vector.every(Number.isFinite) && vector.some(Boolean) ? vector : null };
}

function getUnindexedSignals(afterId, since) {
  return db.prepare(`SELECT s.id, s.role, s.task, s.tried FROM post_signals s JOIN posts p ON p.id = s.post_id
    LEFT JOIN signal_reference_vectors v ON v.signal_id = s.id
    WHERE s.id > ? AND p.crawled_at >= ? AND s.vector IS NULL AND v.signal_id IS NULL
    ORDER BY s.id LIMIT 100`).all(afterId, since);
}

function saveSignalReferenceVector(id, vector) {
  db.prepare('INSERT OR IGNORE INTO signal_reference_vectors (signal_id, vector) SELECT id, ? FROM post_signals WHERE id = ?')
    .run(JSON.stringify(vector), id);
}

function getSignalsByIds(ids, { includeVectors = false } = {}) {
  const rows = db.prepare(`SELECT s.id, s.post_id, s.type, s.role, s.task, s.quote, s.side, s.severity, s.tried, p.title, p.url, p.source_id, src.name AS source_name
    ${includeVectors ? ', COALESCE(v.vector, s.vector) AS vector' : ''}
    FROM post_signals s JOIN posts p ON p.id = s.post_id LEFT JOIN sources src ON src.id = p.source_id
    ${includeVectors ? 'LEFT JOIN signal_reference_vectors v ON v.signal_id = s.id' : ''}
    WHERE s.id IN (SELECT value FROM json_each(?)) ORDER BY s.id`).all(JSON.stringify(ids));
  return includeVectors ? rows.map(decodeSignalVector) : rows;
}

function saveSignalVector(id, vector) {
  db.prepare('UPDATE post_signals SET vector = ? WHERE id = ?').run(JSON.stringify(vector), id);
}

function saveSignalClusters(week, clusters) {
  const upsert = db.prepare(`INSERT INTO signal_clusters (week, anchor, snapshot) VALUES (?, ?, ?)
    ON CONFLICT(week, anchor) DO UPDATE SET snapshot = excluded.snapshot WHERE signal_clusters.result IS NULL
      AND (signal_clusters.review IS NULL OR json_type(signal_clusters.snapshot, '$.grade') IS NULL)`);
  db.transaction(() => {
    const history = db.prepare(`SELECT c.week, c.anchor, c.snapshot, c.review, c.reviewed_at, original.review AS previous_review
      FROM signal_clusters c LEFT JOIN signal_clusters original
        ON original.week = json_extract(c.snapshot, '$.inherited_review.week')
        AND original.anchor = json_extract(c.snapshot, '$.inherited_review.anchor')
      WHERE c.week <= ? AND (c.review IS NOT NULL OR (c.week < ? AND json_extract(c.snapshot, '$.inherited_review.value') IS NOT NULL))
      ORDER BY COALESCE(c.reviewed_at, original.reviewed_at) DESC, c.week DESC, c.anchor`).all(week, week)
      .map((row) => {
        const snapshot = JSON.parse(row.snapshot);
        return { ...row, ids: new Set(snapshot.signal_ids), origin: row.review
          ? { week: row.week, anchor: row.anchor, value: row.review }
          : { ...snapshot.inherited_review, value: row.previous_review ?? snapshot.inherited_review.value } };
      });
    for (const cluster of clusters) {
      const candidate = history.map((row) => {
        const overlap = cluster.signal_ids.filter((id) => row.ids.has(id)).length;
        return { row, overlap, ratio: overlap / (row.ids.size + cluster.signal_ids.length - overlap) };
      }).filter(({ overlap, ratio, row }) => ratio >= 0.5 && (overlap >= 2 || (row.ids.size === 1 && cluster.signal_ids.length === 1)))
        .sort((a, b) => b.ratio - a.ratio || b.overlap - a.overlap)[0]?.row;
      const inherited = candidate && (candidate.week !== week || candidate.anchor !== cluster.anchor)
        ? { inherited_review: candidate.origin } : {};
      upsert.run(week, cluster.anchor, JSON.stringify({ ...cluster, ...inherited }));
    }
    const anchors = new Set(clusters.map((cluster) => cluster.anchor));
    const remove = db.prepare('DELETE FROM signal_clusters WHERE week = ? AND anchor = ?');
    for (const row of db.prepare('SELECT anchor FROM signal_clusters WHERE week = ? AND review IS NULL AND result IS NULL').all(week)) {
      if (!anchors.has(row.anchor)) remove.run(week, row.anchor);
    }
  }).immediate();
}

function getSignalClusters(week) {
  const clusters = db.prepare(`SELECT c.*, original.review AS previous_review, original.result AS previous_result,
    original.opportunity_id AS previous_opportunity FROM signal_clusters c LEFT JOIN signal_clusters original
      ON original.week = json_extract(c.snapshot, '$.inherited_review.week')
      AND original.anchor = json_extract(c.snapshot, '$.inherited_review.anchor') WHERE c.week = ?`).all(week)
    .map(({ snapshot, previous_review, previous_result, previous_opportunity, ...row }) => {
      const cluster = JSON.parse(snapshot);
      const sameWeek = cluster.inherited_review?.week === week;
      return { ...cluster, ...row, review: row.review ?? previous_review ?? cluster.inherited_review?.value ?? null,
        result: row.result ?? (sameWeek ? previous_result : null), opportunity_id: row.opportunity_id ?? (sameWeek ? previous_opportunity : null) };
    });
  const superseded = new Set(clusters.filter((row) => row.inherited_review?.week === week).map((row) => row.inherited_review.anchor));
  return clusters.filter((row) => !superseded.has(row.anchor)).sort((a, b) => b.score - a.score || a.anchor - b.anchor);
}

function markInterruptedSignalClusters() {
  db.prepare("UPDATE signal_clusters SET result = 'failed' WHERE result = 'running'").run();
}

function reviewSignalCluster(week, anchor, review) {
  return Boolean(db.prepare('UPDATE signal_clusters SET review = ?, reviewed_at = ? WHERE week = ? AND anchor = ?').run(review, Date.now(), week, anchor).changes);
}

function getSignalSourceReviews() {
  return db.prepare(`SELECT json_extract(src.value, '$.source_id') AS source_id, s.name,
    COUNT(*) AS reviewed, COUNT(CASE WHEN c.review = 'confirmed' THEN 1 END) AS confirmed
    FROM signal_clusters c, json_each(c.snapshot, '$.sources') src
    JOIN sources s ON s.id = json_extract(src.value, '$.source_id')
    WHERE c.review IN ('confirmed', 'rejected') GROUP BY source_id, s.name ORDER BY reviewed DESC, source_id`).all();
}

function claimSignalCluster(week, anchor) {
  return Boolean(db.prepare(`UPDATE signal_clusters SET result = 'running' WHERE week = ? AND anchor = ? AND result IS NULL
    AND COALESCE(review, json_extract(snapshot, '$.inherited_review.value'), '') <> 'rejected'`).run(week, anchor).changes);
}

function countSignalClusterAttempts(week) {
  return db.prepare('SELECT COUNT(*) AS count FROM signal_clusters WHERE week = ? AND result IS NOT NULL').get(week).count;
}

function finishSignalCluster(week, anchor, result, opportunityId = null, signals = [], verdict = null) {
  db.transaction(() => {
    db.prepare("UPDATE signal_clusters SET result = ?, opportunity_id = ?, snapshot = json_set(snapshot, '$.verdict', json(?)) WHERE week = ? AND anchor = ?")
      .run(result, opportunityId, JSON.stringify(verdict), week, anchor);
    if (opportunityId) linkOpportunitySignals(opportunityId, signals);
  }).immediate();
}

function linkOpportunitySignals(opportunityId, signals) {
  const insert = db.prepare('INSERT OR IGNORE INTO opportunity_signals VALUES (?, ?)');
  for (const row of signals) {
    insert.run(opportunityId, row.id);
    addPostOpportunity(row.post_id, opportunityId);
  }
}

function addSinglePostOpportunity(opportunity, signals, vector) {
  return db.transaction(() => {
    const opportunityId = addOpportunity(opportunity);
    linkOpportunitySignals(opportunityId, signals);
    if (vector) addOpportunityVector(opportunityId, vector);
    updatePostAnalysisStatus(signals[0].post_id, 'signals_extracted', true);
    return opportunityId;
  }).immediate();
}

function getOpportunityReferenceAnchors(ids) {
  const wanted = `WITH wanted(id) AS (SELECT value FROM json_each(?))`;
  const param = JSON.stringify(ids);
  const signals = db.prepare(`${wanted}
    SELECT os.opportunity_id, COALESCE(v.vector, s.vector) AS vector FROM wanted w
    JOIN opportunity_signals os ON os.opportunity_id = w.id JOIN post_signals s ON s.id = os.signal_id
    LEFT JOIN signal_reference_vectors v ON v.signal_id = s.id WHERE s.side = 'buyer'`).all(param).map(decodeSignalVector);
  const fallback = db.prepare(`${wanted} SELECT v.opportunity_id, v.vector FROM wanted w
    JOIN opportunity_vectors v ON v.opportunity_id = w.id`).all(param).map(decodeSignalVector);
  const posts = db.prepare(`${wanted}
    SELECT po.opportunity_id, po.post_id FROM wanted w JOIN post_opportunities po ON po.opportunity_id = w.id
    UNION SELECT r.opportunity_id, r.post_id FROM wanted w JOIN post_ai_opportunity_results r ON r.opportunity_id = w.id WHERE r.result_status = 'accepted'
    UNION SELECT os.opportunity_id, s.post_id FROM wanted w JOIN opportunity_signals os ON os.opportunity_id = w.id JOIN post_signals s ON s.id = os.signal_id`).all(param);
  return { signals, fallback, posts };
}

function getOpportunitySignals(id) {
  return db.prepare(`SELECT s.id, s.type, s.role, s.task, s.quote, s.side, s.severity, s.tried, p.id AS post_id, p.url, p.title
    FROM opportunity_signals os JOIN post_signals s ON s.id = os.signal_id JOIN posts p ON p.id = s.post_id
    WHERE os.opportunity_id = ? ORDER BY s.id`).all(id);
}

function getPostAiAnalysis(postId, endpointId) {
  return db.prepare('SELECT * FROM post_ai_analyses WHERE post_id = ? AND endpoint_id = ?')
    .get(postId, String(endpointId));
}

function addPostAiAnalysis(analysis) {
  const values = [
    analysis.post_id,
    String(analysis.endpoint_id),
    nullableNumber(analysis.ai_endpoint_index, true),
    String(analysis.ai_base_url_host || ''),
    String(analysis.ai_provider || ''),
    String(analysis.ai_model || ''),
    String(analysis.ai_thinking_type || ''),
    String(analysis.status || 'unknown'),
    analysis.is_valuable === null || analysis.is_valuable === undefined ? null : (analysis.is_valuable ? 1 : 0),
    String(analysis.error_message || ''),
    nullableNumber(analysis.duration_ms),
    nullableNumber(analysis.opportunity_count),
    nullableNumber(analysis.hard_rejected_count) || 0,
  ];
  db.prepare(`
    INSERT INTO post_ai_analyses (
      post_id, endpoint_id, ai_endpoint_index, ai_base_url_host, ai_provider, ai_model,
      ai_thinking_type, status, is_valuable, error_message, duration_ms,
      opportunity_count, hard_rejected_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(post_id, endpoint_id) DO UPDATE SET
      ai_endpoint_index = excluded.ai_endpoint_index,
      ai_base_url_host = excluded.ai_base_url_host,
      ai_provider = excluded.ai_provider,
      ai_model = excluded.ai_model,
      ai_thinking_type = excluded.ai_thinking_type,
      status = excluded.status,
      is_valuable = excluded.is_valuable,
      error_message = excluded.error_message,
      duration_ms = excluded.duration_ms,
      opportunity_count = excluded.opportunity_count,
      hard_rejected_count = excluded.hard_rejected_count,
      created_at = unixepoch('now') * 1000
  `).run(...values);

  const row = getPostAiAnalysis(analysis.post_id, analysis.endpoint_id);
  db.prepare('DELETE FROM post_ai_opportunity_results WHERE analysis_id = ?').run(row.id);
  return Number(row.id);
}

function addPostAiOpportunityResult(result) {
  return db.prepare(`
    INSERT INTO post_ai_opportunity_results (
      analysis_id, post_id, endpoint_id, opportunity_id, result_status, direction_json, matched_keywords
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    result.analysis_id,
    result.post_id,
    String(result.endpoint_id),
    nullableNumber(result.opportunity_id, true),
    String(result.result_status),
    JSON.stringify(result.direction || {}),
    JSON.stringify(Array.isArray(result.matched_keywords) ? result.matched_keywords : []),
  );
}

const RADAR_REVIEW_STATUSES = new Set(['unread', 'irrelevant', 'later', 'favorite', 'ignored']);

function normalizeRadarReviewStatus(value, { allowAll = false, fallback = 'unread' } = {}) {
  const status = String(value === undefined || value === null || value === '' ? fallback : value)
    .trim()
    .toLowerCase();
  if (allowAll && status === 'all') return 'all';
  if (!RADAR_REVIEW_STATUSES.has(status)) {
    throw new Error('invalid radar raw item review_status');
  }
  return status;
}

function normalizeRadarMappedStatus(value, fallback = 'all') {
  const status = String(value === undefined || value === null || value === '' ? fallback : value)
    .trim()
    .toLowerCase();
  if (!['unmapped', 'mapped', 'all'].includes(status)) {
    throw new Error('invalid radar raw item mapped_status');
  }
  return status;
}

function appendRadarRawItemFilters(where, params, filters = {}) {
  const legacyStatus = filters.status;
  const mappedStatus = normalizeRadarMappedStatus(filters.mapped_status ?? filters.mappedStatus ?? legacyStatus, legacyStatus ? 'unmapped' : 'all');
  if (mappedStatus === 'unmapped') {
    where.push('(ri.entity_id IS NULL OR re.id IS NULL)');
  } else if (mappedStatus === 'mapped') {
    where.push('ri.entity_id IS NOT NULL AND re.id IS NOT NULL');
  }

  const reviewStatus = normalizeRadarReviewStatus(filters.review_status ?? filters.reviewStatus, {
    allowAll: true,
    fallback: 'unread',
  });
  if (reviewStatus !== 'all') {
    where.push("COALESCE(ri.review_status, 'unread') = @reviewStatus");
    params.reviewStatus = reviewStatus;
  }

  if (filters.source_id !== undefined && filters.source_id !== null && filters.source_id !== '') {
    const sourceId = Number(filters.source_id);
    if (!Number.isInteger(sourceId) || sourceId <= 0) {
      throw new Error('invalid source_id');
    }
    where.push('ri.source_id = @sourceId');
    params.sourceId = sourceId;
  }

  if (filters.page_id !== undefined && filters.page_id !== null && filters.page_id !== '') {
    const pageId = Number(filters.page_id);
    if (!Number.isInteger(pageId) || pageId <= 0) {
      throw new Error('invalid page_id');
    }
    where.push('ri.page_id = @pageId');
    params.pageId = pageId;
  }

  const q = String(filters.q ?? filters.query ?? '').trim();
  if (q) {
    const escaped = q
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');
    where.push("(ri.raw_name LIKE @q ESCAPE '\\' OR ri.raw_url LIKE @q ESCAPE '\\' OR ri.normalized_url LIKE @q ESCAPE '\\')");
    params.q = `%${escaped}%`;
  }

  return { mappedStatus, reviewStatus };
}

function getRadarRawItemBaseFromSql() {
  return `
    FROM radar_raw_items ri
    LEFT JOIN radar_sources rs ON rs.id = ri.source_id
    LEFT JOIN radar_pages rp ON rp.id = ri.page_id
    LEFT JOIN radar_entities re
      ON re.id = ri.entity_id
     AND re.deleted_at IS NULL
  `;
}

function upsertRadarRawItem(data = {}) {
  const projectId = Number(data.project_id);
  const sourceId = Number(data.source_id);
  const pageId = Number(data.page_id);
  const runId = data.run_id === null || data.run_id === undefined || data.run_id === ''
    ? null
    : Number(data.run_id);
  const rawName = String(data.raw_name || '').trim();
  const rawUrl = String(data.raw_url || '').trim();
  const normalizedUrl = String(data.normalized_url || '').trim();
  const normalizedName = String(data.normalized_raw_name || '').trim();
  const now = Number(data.seen_at) || nowTimestamp();

  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('invalid radar raw item project_id');
  }
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    throw new Error('invalid radar raw item source_id');
  }
  if (!Number.isInteger(pageId) || pageId <= 0) {
    throw new Error('invalid radar raw item page_id');
  }
  if (!rawName && !normalizedUrl) {
    throw new Error('radar raw item raw_name is required');
  }
  if (!normalizedUrl && !normalizedName) {
    throw new Error('radar raw item normalized_raw_name is required');
  }

  const existing = normalizedUrl
    ? db.prepare(`
      SELECT *
      FROM radar_raw_items
      WHERE project_id = ?
        AND source_id = ?
        AND normalized_url = ?
      LIMIT 1
    `).get(projectId, sourceId, normalizedUrl)
    : db.prepare(`
      SELECT *
      FROM radar_raw_items
      WHERE project_id = ?
        AND source_id = ?
        AND page_id = ?
        AND normalized_raw_name = ?
      LIMIT 1
    `).get(projectId, sourceId, pageId, normalizedName);

  if (existing) {
    db.prepare(`
      UPDATE radar_raw_items
      SET
        run_id = ?,
        raw_name = ?,
        raw_url = ?,
        normalized_url = ?,
        last_seen_at = ?,
        seen_count = COALESCE(seen_count, 0) + 1
      WHERE id = ?
    `).run(runId, rawName, rawUrl, normalizedUrl, now, existing.id);
    return {
      id: existing.id,
      created: false,
    };
  }

  const info = db.prepare(`
    INSERT INTO radar_raw_items
      (
        project_id,
        source_id,
        page_id,
        run_id,
        raw_name,
        raw_url,
        normalized_url,
        normalized_raw_name,
        first_seen_at,
        last_seen_at,
        seen_count,
        entity_id,
        review_status,
        reviewed_at,
        review_note
      )
    VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, 'unread', NULL, NULL)
  `).run(
    projectId,
    sourceId,
    pageId,
    runId,
    rawName,
    rawUrl,
    normalizedUrl,
    normalizedName,
    now,
    now,
  );

  return {
    id: Number(info.lastInsertRowid),
    created: true,
  };
}

function getRadarRawItems(projectId, filters = {}) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  const safePage = Math.max(1, Number(filters.page) || 1);
  const safePageSize = Math.min(200, Math.max(1, Number(filters.page_size || filters.pageSize) || 50));
  const offset = (safePage - 1) * safePageSize;
  const where = ['ri.project_id = @projectId'];
  const params = {
    projectId: pid,
    limit: safePageSize,
    offset,
  };
  appendRadarRawItemFilters(where, params, filters);

  const sort = String(filters.sort || 'last_seen_desc').trim().toLowerCase();
  // v1 default ordering for manual normalization queue:
  // 1) items with usable URL first, 2) higher seen_count first, 3) more recent last_seen_at first.
  // If source_count aggregation is introduced later, we can promote source_count as higher-priority sort key.
  // Keep this lightweight for now and avoid larger schema/query rewrites.
  let orderBySql = `
    (CASE
      WHEN COALESCE(ri.normalized_url, '') <> '' OR COALESCE(ri.raw_url, '') <> '' THEN 1
      ELSE 0
    END) DESC,
    COALESCE(ri.seen_count, 0) DESC,
    ri.last_seen_at DESC,
    ri.id DESC
  `;
  if (sort === 'first_seen_desc') {
    orderBySql = 'ri.first_seen_at DESC, ri.id DESC';
  }

  const whereSql = `WHERE ${where.join(' AND ')}`;
  const baseFromSql = getRadarRawItemBaseFromSql();

  const total = db.prepare(`SELECT COUNT(*) AS count ${baseFromSql} ${whereSql}`).get(params).count;

  const items = db.prepare(`
    SELECT
      ri.id,
      ri.project_id,
      ri.source_id,
      COALESCE(rs.name, '') AS source_name,
      ri.page_id,
      COALESCE(rp.name, '') AS page_name,
      ri.raw_name,
      ri.normalized_raw_name,
      ri.raw_url,
      ri.normalized_url AS normalized_url,
      ri.first_seen_at,
      ri.last_seen_at,
      ri.seen_count,
      ri.entity_id,
      COALESCE(ri.review_status, 'unread') AS review_status,
      ri.reviewed_at,
      COALESCE(ri.review_note, '') AS review_note,
      COALESCE(re.unique_name, '') AS unique_name
    ${baseFromSql}
    ${whereSql}
    ORDER BY ${orderBySql}
    LIMIT @limit OFFSET @offset
  `).all(params);

  return {
    items,
    total,
    page: safePage,
    page_size: safePageSize,
  };
}

function getRadarRawItemById(id) {
  const rawItemId = Number(id);
  if (!Number.isInteger(rawItemId) || rawItemId <= 0) {
    throw new Error('invalid radar raw item id');
  }

  return db.prepare(`
    SELECT *
    FROM radar_raw_items
    WHERE id = ?
  `).get(rawItemId);
}

function updateRadarRawItemReviewStatus(rawItemId, reviewStatus, options = {}) {
  const rid = Number(rawItemId);
  if (!Number.isInteger(rid) || rid <= 0) {
    throw new Error('invalid radar raw item id');
  }
  const status = normalizeRadarReviewStatus(reviewStatus);
  const noteProvided = Object.prototype.hasOwnProperty.call(options, 'review_note')
    || Object.prototype.hasOwnProperty.call(options, 'reviewNote');
  const reviewNote = noteProvided
    ? String(options.review_note ?? options.reviewNote ?? '').trim()
    : null;
  const reviewedAt = status === 'unread' ? null : nowTimestamp();

  const existing = getRadarRawItemById(rid);
  if (!existing) return null;

  if (noteProvided) {
    db.prepare(`
      UPDATE radar_raw_items
      SET review_status = ?,
          reviewed_at = ?,
          review_note = ?
      WHERE id = ?
    `).run(status, reviewedAt, reviewNote, rid);
  } else {
    db.prepare(`
      UPDATE radar_raw_items
      SET review_status = ?,
          reviewed_at = ?
      WHERE id = ?
    `).run(status, reviewedAt, rid);
  }

  return getRadarRawItemById(rid);
}

function bulkUpdateRadarRawItemReviewStatus(projectId, reviewStatus, filters = {}) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }
  const status = normalizeRadarReviewStatus(reviewStatus);
  const where = ['ri.project_id = @projectId'];
  const params = {
    projectId: pid,
    targetReviewStatus: status,
    reviewedAt: status === 'unread' ? null : nowTimestamp(),
  };
  appendRadarRawItemFilters(where, params, filters);
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const info = db.prepare(`
    UPDATE radar_raw_items
    SET review_status = @targetReviewStatus,
        reviewed_at = @reviewedAt
    WHERE id IN (
      SELECT ri.id
      ${getRadarRawItemBaseFromSql()}
      ${whereSql}
    )
  `).run(params);
  return {
    updatedCount: Number(info.changes || 0),
  };
}

function listRadarUnmappedRawItemsForAutoNormalize(projectId, filters = {}) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  const where = ['ri.project_id = @projectId'];
  const params = { projectId: pid };
  appendRadarRawItemFilters(where, params, {
    ...filters,
    mapped_status: 'unmapped',
    review_status: filters.review_status ?? filters.reviewStatus ?? 'all',
  });
  if (Array.isArray(filters.review_status_in) && filters.review_status_in.length) {
    const statuses = filters.review_status_in.map((status) => normalizeRadarReviewStatus(status));
    const placeholders = statuses.map((_, idx) => `@reviewStatusIn${idx}`);
    statuses.forEach((status, idx) => {
      params[`reviewStatusIn${idx}`] = status;
    });
    where.push(`COALESCE(ri.review_status, 'unread') IN (${placeholders.join(', ')})`);
  }

  return db.prepare(`
    SELECT
      ri.id,
      ri.project_id,
      ri.source_id,
      ri.page_id,
      ri.raw_name,
      ri.raw_url,
      ri.normalized_url,
      ri.normalized_raw_name,
      ri.first_seen_at,
      ri.last_seen_at,
      ri.seen_count,
      ri.entity_id,
      COALESCE(ri.review_status, 'unread') AS review_status
    ${getRadarRawItemBaseFromSql()}
    WHERE ${where.join(' AND ')}
    ORDER BY ri.id ASC
  `).all(params);
}

function createRadarEntity(data = {}) {
  const projectId = Number(data.project_id ?? data.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('invalid radar project id');
  }

  const project = getRadarProject(projectId);
  if (!project) {
    throw new Error('radar project not found');
  }

  const uniqueName = String(data.unique_name ?? data.uniqueName ?? '').trim();
  if (!uniqueName) {
    throw new Error('radar entity unique_name is required');
  }

  const existing = db.prepare(`
    SELECT id
    FROM radar_entities
    WHERE project_id = ?
      AND unique_name = ?
      AND deleted_at IS NULL
    LIMIT 1
  `).get(projectId, uniqueName);
  if (existing) {
    throw new Error('radar entity unique_name already exists');
  }

  const now = nowTimestamp();
  const info = db.prepare(`
    INSERT INTO radar_entities
      (project_id, unique_name, entity_type, note, created_at, updated_at, deleted_at)
    VALUES
      (?, ?, ?, ?, ?, ?, NULL)
  `).run(
    projectId,
    uniqueName,
    String(data.entity_type ?? data.entityType ?? 'item').trim() || 'item',
    String(data.note ?? '').trim(),
    now,
    now,
  );

  return db.prepare('SELECT * FROM radar_entities WHERE id = ?').get(info.lastInsertRowid);
}

function getRadarEntityById(id) {
  const entityId = Number(id);
  if (!Number.isInteger(entityId) || entityId <= 0) {
    throw new Error('invalid radar entity id');
  }

  return db.prepare(`
    SELECT *
    FROM radar_entities
    WHERE id = ?
      AND deleted_at IS NULL
  `).get(entityId);
}

function updateRadarEntity(id, data = {}) {
  const entityId = Number(id);
  if (!Number.isInteger(entityId) || entityId <= 0) {
    throw new Error('invalid radar entity id');
  }

  const existing = getRadarEntityById(entityId);
  if (!existing) return null;

  const nextUniqueName = data.unique_name === undefined && data.uniqueName === undefined
    ? String(existing.unique_name || '').trim()
    : String(data.unique_name ?? data.uniqueName ?? '').trim();
  if (!nextUniqueName) {
    throw new Error('radar entity unique_name is required');
  }

  const duplicate = db.prepare(`
    SELECT id
    FROM radar_entities
    WHERE project_id = ?
      AND unique_name = ?
      AND deleted_at IS NULL
      AND id != ?
    LIMIT 1
  `).get(existing.project_id, nextUniqueName, entityId);
  if (duplicate) {
    throw new Error('radar entity unique_name already exists');
  }

  db.prepare(`
    UPDATE radar_entities
    SET
      unique_name = ?,
      entity_type = ?,
      note = ?,
      updated_at = ?
    WHERE id = ?
      AND deleted_at IS NULL
  `).run(
    nextUniqueName,
    data.entity_type === undefined && data.entityType === undefined
      ? String(existing.entity_type || 'item')
      : (String(data.entity_type ?? data.entityType ?? 'item').trim() || 'item'),
    data.note === undefined ? String(existing.note || '') : String(data.note || '').trim(),
    nowTimestamp(),
    entityId,
  );

  return getRadarEntityById(entityId);
}

function softDeleteRadarEntity(id) {
  const entityId = Number(id);
  if (!Number.isInteger(entityId) || entityId <= 0) {
    throw new Error('invalid radar entity id');
  }

  const deletedAt = nowTimestamp();
  const removeEntityMappings = db.transaction((targetEntityId, targetDeletedAt) => {
    const result = db.prepare(`
      UPDATE radar_entities
      SET deleted_at = ?, updated_at = ?
      WHERE id = ?
        AND deleted_at IS NULL
    `).run(targetDeletedAt, targetDeletedAt, targetEntityId);

    if (result.changes > 0) {
      db.prepare(`
        UPDATE radar_raw_items
        SET entity_id = NULL
        WHERE entity_id = ?
      `).run(targetEntityId);
      db.prepare(`
        DELETE FROM radar_entity_aliases
        WHERE entity_id = ?
      `).run(targetEntityId);
    }

    return result;
  });
  const result = removeEntityMappings(entityId, deletedAt);

  return {
    ok: result.changes > 0,
    deletedAt: result.changes > 0 ? deletedAt : null,
  };
}

function setRadarRawItemEntity(rawItemId, entityId) {
  const rid = Number(rawItemId);
  if (!Number.isInteger(rid) || rid <= 0) {
    throw new Error('invalid radar raw item id');
  }

  const normalizedEntityId = entityId === null || entityId === undefined || entityId === ''
    ? null
    : Number(entityId);
  if (normalizedEntityId !== null && (!Number.isInteger(normalizedEntityId) || normalizedEntityId <= 0)) {
    throw new Error('invalid radar entity id');
  }

  const result = db.prepare(`
    UPDATE radar_raw_items
    SET entity_id = ?
    WHERE id = ?
  `).run(normalizedEntityId, rid);

  return {
    ok: result.changes > 0,
  };
}

function upsertRadarEntityAlias(data = {}) {
  const projectId = Number(data.project_id ?? data.projectId);
  const entityId = Number(data.entity_id ?? data.entityId);
  const rawName = String(data.raw_name ?? data.rawName ?? '').trim();
  const normalizedRawName = String(data.normalized_raw_name ?? data.normalizedRawName ?? '').trim();
  const now = Number(data.created_at) || nowTimestamp();

  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('invalid radar project id');
  }
  if (!Number.isInteger(entityId) || entityId <= 0) {
    throw new Error('invalid radar entity id');
  }
  if (!rawName) {
    throw new Error('radar alias raw_name is required');
  }
  if (!normalizedRawName) {
    throw new Error('radar alias normalized_raw_name is required');
  }

  const existing = db.prepare(`
    SELECT *
    FROM radar_entity_aliases
    WHERE project_id = ?
      AND normalized_raw_name = ?
    LIMIT 1
  `).get(projectId, normalizedRawName);

  if (existing && Number(existing.entity_id) !== entityId) {
    throw new Error('radar alias conflict');
  }

  if (existing) {
    db.prepare(`
      UPDATE radar_entity_aliases
      SET
        entity_id = ?,
        raw_name = ?
      WHERE id = ?
    `).run(entityId, rawName, existing.id);

    return db.prepare('SELECT * FROM radar_entity_aliases WHERE id = ?').get(existing.id);
  }

  const info = db.prepare(`
    INSERT INTO radar_entity_aliases
      (project_id, entity_id, raw_name, normalized_raw_name, created_at)
    VALUES
      (?, ?, ?, ?, ?)
  `).run(projectId, entityId, rawName, normalizedRawName, now);

  return db.prepare('SELECT * FROM radar_entity_aliases WHERE id = ?').get(info.lastInsertRowid);
}

function applyRadarAutoNormalizeBySuggestedNames(projectId, rows = [], defaultEntityType = 'item') {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }
  if (!Array.isArray(rows)) {
    throw new Error('rows must be an array');
  }

  const run = db.transaction((targetProjectId, inputRows, entityType) => {
    const result = {
      mappedToExistingCount: 0,
      createdEntityCount: 0,
      mappedToNewCount: 0,
      skippedCount: 0,
      errors: [],
    };
    const entityCache = new Map();
    const createEntityStmt = db.prepare(`
      INSERT INTO radar_entities
        (project_id, unique_name, entity_type, note, created_at, updated_at, deleted_at)
      VALUES
        (?, ?, ?, '', ?, ?, NULL)
    `);
    const getActiveEntityByNameStmt = db.prepare(`
      SELECT *
      FROM radar_entities
      WHERE project_id = ?
        AND unique_name = ?
        AND deleted_at IS NULL
      LIMIT 1
    `);
    const getRawItemForMappingStmt = db.prepare(`
      SELECT *
      FROM radar_raw_items
      WHERE id = ?
        AND project_id = ?
        AND entity_id IS NULL
      LIMIT 1
    `);

    for (const row of inputRows) {
      const rawItemId = Number(row?.raw_item_id);
      const uniqueName = String(row?.suggested_unique_name || '').trim();
      if (!Number.isInteger(rawItemId) || rawItemId <= 0 || !uniqueName) {
        result.skippedCount += 1;
        result.errors.push(`invalid_row:${rawItemId || 'unknown'}`);
        continue;
      }

      const rawItem = getRawItemForMappingStmt.get(rawItemId, targetProjectId);
      if (!rawItem) {
        result.skippedCount += 1;
        result.errors.push(`raw_item_not_unmapped:${rawItemId}`);
        continue;
      }
      if (!String(rawItem.normalized_url || rawItem.raw_url || '').trim()) {
        result.skippedCount += 1;
        result.errors.push(`raw_item_without_url:${rawItemId}`);
        continue;
      }

      let entityRef = entityCache.get(uniqueName) || null;
      if (!entityRef) {
        const existingEntityByName = getActiveEntityByNameStmt.get(targetProjectId, uniqueName) || null;
        if (existingEntityByName) {
          entityRef = { entity: existingEntityByName, isNewEntity: false };
        } else {
          const now = nowTimestamp();
          const info = createEntityStmt.run(
            targetProjectId,
            uniqueName,
            String(entityType || 'item').trim() || 'item',
            now,
            now,
          );
          const createdEntity = db.prepare('SELECT * FROM radar_entities WHERE id = ?').get(info.lastInsertRowid);
          entityRef = { entity: createdEntity, isNewEntity: true };
          result.createdEntityCount += 1;
        }
        entityCache.set(uniqueName, entityRef);
      }

      setRadarRawItemEntity(rawItem.id, entityRef.entity.id);
      upsertRadarObservation({
        project_id: rawItem.project_id,
        entity_id: entityRef.entity.id,
        source_id: rawItem.source_id,
        page_id: rawItem.page_id,
        raw_item_id: rawItem.id,
        first_seen_at: rawItem.first_seen_at,
        last_seen_at: rawItem.last_seen_at,
        seen_count: rawItem.seen_count,
      });

      if (entityRef.isNewEntity) {
        result.mappedToNewCount += 1;
      } else {
        result.mappedToExistingCount += 1;
      }
    }

    return result;
  });

  return run(pid, rows, defaultEntityType);
}

function upsertRadarObservation(data = {}) {
  const projectId = Number(data.project_id ?? data.projectId);
  const entityId = Number(data.entity_id ?? data.entityId);
  const sourceId = Number(data.source_id ?? data.sourceId);
  const pageId = Number(data.page_id ?? data.pageId);
  const rawItemId = data.raw_item_id === null || data.rawItemId === null || data.raw_item_id === undefined || data.rawItemId === undefined
    ? null
    : Number(data.raw_item_id ?? data.rawItemId);
  const firstSeenAt = Number(data.first_seen_at ?? data.firstSeenAt) || nowTimestamp();
  const lastSeenAt = Number(data.last_seen_at ?? data.lastSeenAt) || nowTimestamp();
  const seenCount = Math.max(1, Number(data.seen_count ?? data.seenCount) || 1);

  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('invalid radar project id');
  }
  if (!Number.isInteger(entityId) || entityId <= 0) {
    throw new Error('invalid radar entity id');
  }
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    throw new Error('invalid radar source id');
  }
  if (!Number.isInteger(pageId) || pageId <= 0) {
    throw new Error('invalid radar page id');
  }
  if (rawItemId !== null && (!Number.isInteger(rawItemId) || rawItemId <= 0)) {
    throw new Error('invalid radar raw item id');
  }

  const existing = db.prepare(`
    SELECT *
    FROM radar_observations
    WHERE project_id = ?
      AND entity_id = ?
      AND source_id = ?
      AND page_id = ?
    LIMIT 1
  `).get(projectId, entityId, sourceId, pageId);

  if (existing) {
    db.prepare(`
      UPDATE radar_observations
      SET
        raw_item_id = ?,
        first_seen_at = ?,
        last_seen_at = ?,
        seen_count = ?
      WHERE id = ?
    `).run(rawItemId, firstSeenAt, lastSeenAt, seenCount, existing.id);

    return db.prepare('SELECT * FROM radar_observations WHERE id = ?').get(existing.id);
  }

  const info = db.prepare(`
    INSERT INTO radar_observations
      (project_id, entity_id, source_id, page_id, raw_item_id, first_seen_at, last_seen_at, seen_count)
    VALUES
      (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(projectId, entityId, sourceId, pageId, rawItemId, firstSeenAt, lastSeenAt, seenCount);

  return db.prepare('SELECT * FROM radar_observations WHERE id = ?').get(info.lastInsertRowid);
}

function listRadarEntities(projectId, q = '') {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  const keyword = String(q || '').trim();
  if (!keyword) {
    return db.prepare(`
      SELECT *
      FROM radar_entities
      WHERE project_id = ?
        AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC
    `).all(pid);
  }

  const escaped = keyword
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
  return db.prepare(`
    SELECT *
    FROM radar_entities
    WHERE project_id = @projectId
      AND deleted_at IS NULL
      AND unique_name LIKE @q ESCAPE '\\'
    ORDER BY created_at DESC, id DESC
  `).all({
    projectId: pid,
    q: `%${escaped}%`,
  });
}

function getRadarEntityDistribution(projectId, filters = {}) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  const safePage = Math.max(1, Number(filters.page) || 1);
  const safePageSize = Math.min(200, Math.max(1, Number(filters.page_size || filters.pageSize) || 50));
  const offset = (safePage - 1) * safePageSize;

  const where = [
    'e.project_id = @projectId',
    'e.deleted_at IS NULL',
    'ri.project_id = @projectId',
    'ri.entity_id IS NOT NULL',
  ];
  const params = {
    projectId: pid,
    limit: safePageSize,
    offset,
  };

  const query = String(filters.q || '').trim();
  if (query) {
    const escaped = query
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');
    where.push("e.unique_name LIKE @query ESCAPE '\\'");
    params.query = `%${escaped}%`;
  }

  const having = [];
  const minSourcesRaw = filters.min_sources ?? filters.minSources;
  if (minSourcesRaw !== undefined && minSourcesRaw !== null && minSourcesRaw !== '') {
    const minSources = Number(minSourcesRaw);
    if (!Number.isInteger(minSources) || minSources < 1) {
      throw new Error('invalid min_sources');
    }
    having.push('COUNT(DISTINCT ri.source_id) >= @minSources');
    params.minSources = minSources;
  }

  const onlySingleSourceRaw = filters.only_single_source ?? filters.onlySingleSource;
  if (String(onlySingleSourceRaw || '').trim() === '1') {
    having.push('COUNT(DISTINCT ri.source_id) = 1');
  }

  const whereSql = `WHERE ${where.join(' AND ')}`;
  const havingSql = having.length ? `HAVING ${having.join(' AND ')}` : '';
  const groupedSql = `
    SELECT
      e.id AS entity_id,
      e.unique_name,
      e.entity_type,
      COUNT(DISTINCT ri.source_id) AS source_count,
      SUM(COALESCE(ri.seen_count, 0)) AS total_seen_count,
      MIN(ri.first_seen_at) AS first_seen_at,
      MAX(ri.first_seen_at) AS latest_raw_first_seen_at,
      MAX(ri.last_seen_at) AS last_seen_at
    FROM radar_entities e
    JOIN radar_raw_items ri ON ri.entity_id = e.id
    ${whereSql}
    GROUP BY e.id
    ${havingSql}
  `;

  const total = db.prepare(`
    SELECT COUNT(*) AS count
    FROM (${groupedSql}) t
  `).get(params).count;

  const entityRows = db.prepare(`
    ${groupedSql}
    ORDER BY latest_raw_first_seen_at DESC, entity_id DESC
    LIMIT @limit OFFSET @offset
  `).all(params);

  if (entityRows.length === 0) {
    return {
      items: [],
      total,
      page: safePage,
      page_size: safePageSize,
    };
  }

  // 第一版跨站统计以 radar_raw_items 的当前 entity_id 映射状态为准，
  // 避免 unmap 后 radar_observations 历史残留导致统计不一致。
  const placeholders = entityRows.map(() => '?').join(', ');
  const sourceRows = db.prepare(`
    SELECT
      ri.entity_id,
      ri.source_id,
      COALESCE(s.name, '') AS source_name,
      MIN(ri.first_seen_at) AS first_seen_at,
      MAX(ri.last_seen_at) AS last_seen_at,
      SUM(COALESCE(ri.seen_count, 0)) AS seen_count
    FROM radar_raw_items ri
    LEFT JOIN radar_sources s ON s.id = ri.source_id
    WHERE ri.project_id = ?
      AND ri.entity_id IN (${placeholders})
      AND ri.entity_id IS NOT NULL
    GROUP BY ri.entity_id, ri.source_id
    ORDER BY ri.entity_id ASC, seen_count DESC, ri.source_id ASC
  `).all(pid, ...entityRows.map((row) => row.entity_id));

  const sourcesByEntityId = new Map();
  for (const row of sourceRows) {
    const entityId = Number(row.entity_id);
    const list = sourcesByEntityId.get(entityId) || [];
    list.push({
      source_id: row.source_id,
      source_name: row.source_name,
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
      seen_count: row.seen_count,
    });
    sourcesByEntityId.set(entityId, list);
  }

  return {
    items: entityRows.map((row) => ({
      entity_id: row.entity_id,
      unique_name: row.unique_name,
      entity_type: row.entity_type,
      source_count: row.source_count,
      total_seen_count: row.total_seen_count,
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
      sources: sourcesByEntityId.get(Number(row.entity_id)) || [],
    })),
    total,
    page: safePage,
    page_size: safePageSize,
  };
}

function getRadarProjectSummary(projectId) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('invalid radar project id');
  }

  const rawItemCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM radar_raw_items
    WHERE project_id = ?
  `).get(pid).count;

  const unmappedRawItemCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM radar_raw_items
    WHERE project_id = ?
      AND entity_id IS NULL
  `).get(pid).count;

  const reviewStatusRows = db.prepare(`
    SELECT COALESCE(review_status, 'unread') AS review_status, COUNT(*) AS count
    FROM radar_raw_items
    WHERE project_id = ?
    GROUP BY COALESCE(review_status, 'unread')
  `).all(pid);
  const reviewCounts = {
    unread: 0,
    irrelevant: 0,
    later: 0,
    favorite: 0,
    ignored: 0,
  };
  for (const row of reviewStatusRows) {
    const status = String(row.review_status || 'unread');
    if (Object.prototype.hasOwnProperty.call(reviewCounts, status)) {
      reviewCounts[status] = Number(row.count || 0);
    }
  }

  const entityCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM radar_entities
    WHERE project_id = ?
      AND deleted_at IS NULL
  `).get(pid).count;

  const sourceCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM radar_sources
    WHERE project_id = ?
      AND deleted_at IS NULL
  `).get(pid).count;

  const pageCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM radar_pages
    WHERE project_id = ?
      AND deleted_at IS NULL
  `).get(pid).count;

  return {
    raw_item_count: rawItemCount,
    unread_raw_item_count: reviewCounts.unread,
    irrelevant_raw_item_count: reviewCounts.irrelevant,
    later_raw_item_count: reviewCounts.later,
    favorite_raw_item_count: reviewCounts.favorite,
    ignored_raw_item_count: reviewCounts.ignored,
    unmapped_raw_item_count: unmappedRawItemCount,
    entity_count: entityCount,
    source_count: sourceCount,
    page_count: pageCount,
  };
}

module.exports = {
  getBusinessStore: () => businessStore,
  initTrendsStore: () => require('./trendsStore').createTrendsStore(db),
  startSignalExtractionRun, finishSignalExtractionRun, getLatestSignalExtractionRun,
  hasSignalExtraction, claimPostSignalExtraction, savePostSignals, getSignalCorpus, getSignalsByIds, saveSignalVector, saveSignalClusters, getSignalClusters,
  addSinglePostOpportunity, getOpportunityReferenceAnchors, getUnindexedSignals, saveSignalReferenceVector,
  reviewSignalCluster, getSignalSourceReviews, claimSignalCluster, finishSignalCluster, getOpportunitySignals, markInterruptedSignalClusters,
  countSignalClusterAttempts,
  initDb,
  getAppSetting,
  setAppSetting,
  listCrawlSites,
  getCrawlSiteById,
  createCrawlSite,
  updateCrawlSite,
  deleteCrawlSite,
  getCrawlSitesTree,
  addSource,
  getSources,
  getSourceById,
  createProfile,
  updateProfile,
  toggleSource,
  updateSourceMaxPages,
  updateSourceCrawlSettings,
  updateBatchSourceCrawlSettings,
  updateSourceDiscoveryTime,
  updateSourceAnalyzeTime,
  updateSourceAnalyzeStats,
  clearSourceCollectedData,
  deleteSource,
  listPagesBySourceId,
  listEnabledPagesBySourceId,
  getSourcePrimaryPage,
  getCrawlPageById,
  createCrawlPage,
  updateCrawlPage,
  deleteCrawlPage,
  resetDatabase,
  getSourceCollectedUrls,
  getPageCollectedUrls,
  urlSeen,
  urlObserved,
  addObservedUrls,
  getDueObservedUrls,
  getDueObservedUrlsOutsidePageIds,
  markObservedUrlDone,
  markObservedUrlRetry,
  markObservedUrlAnalyzeAttempt,
  markObservedUrlCleanEmpty,
  recoverObservedUrl,
  deleteObservedUrl,
  markUrlsSeen,
  markSeenUrlPost,
  postExists,
  getPostByUrl,
  addPost,
  updatePostAnalysisStatus,
  getPostAiAnalysis,
  addPostAiAnalysis,
  addPostAiOpportunityResult,
  addOpportunity,
  addAiRequestLog,
  getAiEndpointStats,
  addPostOpportunity,
  addPostDigest,
  listPostDigests,
  updatePostDigestStatus,
  addOpportunityVector, getOpportunityVector, getBlacklistBuyerSignals, blacklistOpportunity,
  listOpportunityBlacklist, listOpportunityBlacklistHits, hasActiveLegacyOpportunityBlacklist, getActiveOpportunityBlacklist, saveBlacklistTaskVector,
  revokeOpportunityBlacklist, recordOpportunityBlacklistHit,
  getAllOpportunityVectors,
  getOpportunities,
  getPostsComparison,
  getPostComparisonDetail,
  updateOpportunityLabel,
  updateOpportunityNotes,
  getOpportunityById,
  getOpportunityDetail,
  addOpportunityValidationLog,
  getOpportunityValidationLogs,
  getExperiments,
  getExperimentStats,
  expireExperiments,
  startExperiment,
  concludeExperiment,
  getOpportunityPosts,
  addHardRejectRule,
  getHardRejectRules,
  getActiveHardRejectRules,
  toggleHardRejectRule,
  deleteHardRejectRule,
  getStats,
  addUrlRule,
  getUrlRules,
  toggleUrlRule,
  deleteUrlRule,
  addUrlReplaceRule,
  getUrlReplaceRules,
  getUrlReplaceRuleById,
  toggleUrlReplaceRule,
  deleteUrlReplaceRule,
  addCleanRule,
  getCleanRules,
  toggleCleanRule,
  deleteCleanRule,
  createRadarProject,
  listRadarProjects,
  getRadarProject,
  updateRadarProject,
  softDeleteRadarProject,
  clearRadarProjectCollectedData,
  createRadarSource,
  listRadarSources,
  listEnabledRadarSources,
  updateRadarSource,
  softDeleteRadarSource,
  createRadarPage,
  listRadarPages,
  listEnabledRadarPages,
  getRadarPageById,
  updateRadarPage,
  softDeleteRadarPage,
  createRadarExtractRule,
  listRadarExtractRules,
  getFirstActiveRadarExtractRuleByPageId,
  updateRadarExtractRule,
  deleteRadarExtractRule,
  createRadarRun,
  updateRadarRun,
  upsertRadarRawItem,
  getRadarRawItemById,
  updateRadarRawItemReviewStatus,
  bulkUpdateRadarRawItemReviewStatus,
  listRadarUnmappedRawItemsForAutoNormalize,
  getRadarRawItems,
  createRadarEntity,
  getRadarEntityById,
  updateRadarEntity,
  softDeleteRadarEntity,
  setRadarRawItemEntity,
  upsertRadarEntityAlias,
  applyRadarAutoNormalizeBySuggestedNames,
  upsertRadarObservation,
  listRadarEntities,
  getRadarEntityDistribution,
  getRadarProjectSummary,
};

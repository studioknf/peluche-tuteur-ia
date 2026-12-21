import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export const DEFAULT_USER_MEMORY = {
  nom: '',
  age: '',
  situation_familiale: '',
  personnalite: '',
  style: 'oral, cool, bienveillant et concis',
  style_social: '',
  besoins_emotionnels: [],
  animaux: [],
  centres_interet: [],
  amis: [],
  objectifs_souhaits: [],
  preferences_alimentaires: [],
  resume_global: '',
  regles: [
    'Toujours répondre en français avec des phrases courtes adaptées à la lecture vocale.',
    'Ne jamais réciter de longs paragraphes : privilégier le dialogue naturel et fluide.',
    'Valoriser les progrès et rester bienveillant sans jamais juger.'
  ],
  notes: [],
  sleep_enabled: false,
  sleep_start: '20:30',
  sleep_end: '07:30',
  sleep_allow_story: true,
  equipped_accessory: 'none'
};

/**
 * Initialise la base SQLite en mode WAL avec le schéma complet
 * (nodes, edges, memory, usage_logs) et les index de performance (< 5 ms).
 *
 * @param {string} [dbPath] Chemin du fichier SQLite ou ':memory:' pour les tests.
 * @returns {import('better-sqlite3').Database}
 */
export function initDb(dbPath = process.env.DB_PATH || './data/tuteur.db') {
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(dbPath);

  if (!isMemory) {
    db.pragma('journal_mode = WAL');
  }
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = MEMORY');
  db.pragma('busy_timeout = 5000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL DEFAULT 'default',
      course_title TEXT NOT NULL DEFAULT '',
      titre TEXT NOT NULL,
      resume TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL CHECK (type IN ('cours', 'notion', 'tache', 'objectif')),
      score_maitrise INTEGER NOT NULL DEFAULT 0 CHECK (score_maitrise BETWEEN 0 AND 3),
      last_seen TEXT,
      next_review_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS edges (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      relation TEXT NOT NULL CHECK (relation IN ('prerequis_de', 'sous_tache_de', 'lie_a')),
      PRIMARY KEY (source_id, target_id, relation),
      FOREIGN KEY (source_id) REFERENCES nodes(id) ON DELETE CASCADE,
      FOREIGN KEY (target_id) REFERENCES nodes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS memory (
      key TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS usage_logs (
      day TEXT PRIMARY KEY,
      requests INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS chat_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL DEFAULT 'default',
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'libre',
      node_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      avatar TEXT NOT NULL DEFAULT '🧒',
      memory_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS parent_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL DEFAULT 'default',
      speaker_name TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL CHECK (category IN ('substances', 'sexual_content', 'romantic_attachment', 'self_harm_distress', 'violence_danger', 'prompt_injection', 'focus_abandoned')),
      severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
      excerpt TEXT NOT NULL,
      assistant_reply TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'resolved')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS challenge_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL DEFAULT 'default',
      speaker_name TEXT NOT NULL DEFAULT '',
      challenge_type TEXT NOT NULL DEFAULT 'raid_duel' CHECK (challenge_type IN ('raid_duel', 'boss_final')),
      topic TEXT NOT NULL DEFAULT '',
      user_score INTEGER NOT NULL DEFAULT 0,
      boss_score INTEGER NOT NULL DEFAULT 0,
      target_score INTEGER NOT NULL DEFAULT 5,
      winner TEXT NOT NULL DEFAULT 'draw' CHECK (winner IN ('user', 'boss', 'draw', 'abandoned')),
      duration_sec INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS activity_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL DEFAULT 'default',
      event_type TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS exams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL DEFAULT 'default',
      title TEXT NOT NULL,
      subject TEXT NOT NULL DEFAULT '',
      exam_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'done')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_edges_target_rel ON edges(target_id, relation);
    CREATE INDEX IF NOT EXISTS idx_edges_source_rel ON edges(source_id, relation);
    CREATE INDEX IF NOT EXISTS idx_nodes_review ON nodes(score_maitrise ASC, last_seen ASC);
    CREATE INDEX IF NOT EXISTS idx_chat_history_id ON chat_history(id DESC);
    CREATE INDEX IF NOT EXISTS idx_parent_alerts_status ON parent_alerts(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_challenge_history_profile ON challenge_history(profile_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_activity_events_profile ON activity_events(profile_id, event_type, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_exams_profile_date ON exams(profile_id, status, exam_date ASC);
  `);

  // Migration douce de parent_alerts si la base existante n'inclut pas encore 'focus_abandoned'
  const alertTableSql =
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'parent_alerts'").get()?.sql || '';
  if (alertTableSql && !alertTableSql.includes('focus_abandoned')) {
    db.exec(`
      BEGIN TRANSACTION;
      ALTER TABLE parent_alerts RENAME TO parent_alerts_old;
      CREATE TABLE parent_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_id TEXT NOT NULL DEFAULT 'default',
        speaker_name TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL CHECK (category IN ('substances', 'sexual_content', 'romantic_attachment', 'self_harm_distress', 'violence_danger', 'prompt_injection', 'focus_abandoned')),
        severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
        excerpt TEXT NOT NULL,
        assistant_reply TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'resolved')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO parent_alerts (id, profile_id, speaker_name, category, severity, excerpt, assistant_reply, status, created_at)
      SELECT id, profile_id, speaker_name, category, severity, excerpt, assistant_reply, status, created_at
      FROM parent_alerts_old;
      DROP TABLE parent_alerts_old;
      CREATE INDEX IF NOT EXISTS idx_parent_alerts_status ON parent_alerts(status, created_at DESC);
      COMMIT;
    `);
  }

  // Migration douce si chat_history existait déjà sans la colonne profile_id
  const chatCols = db.prepare("PRAGMA table_info(chat_history)").all().map((c) => c.name);
  if (!chatCols.includes('profile_id')) {
    db.exec("ALTER TABLE chat_history ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'default'");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_history_profile ON chat_history(profile_id, id DESC)');

  // Migration douce si nodes existait déjà sans profile_id ou course_title (rattache l'existant à 'default')
  const nodeCols = db.prepare("PRAGMA table_info(nodes)").all().map((c) => c.name);
  if (!nodeCols.includes('profile_id')) {
    db.exec("ALTER TABLE nodes ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'default'");
  }
  if (!nodeCols.includes('course_title')) {
    db.exec("ALTER TABLE nodes ADD COLUMN course_title TEXT NOT NULL DEFAULT ''");
  }
  if (!nodeCols.includes('next_review_at')) {
    db.exec('ALTER TABLE nodes ADD COLUMN next_review_at TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_nodes_profile_review ON nodes(profile_id, score_maitrise ASC, last_seen ASC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_nodes_next_review ON nodes(profile_id, next_review_at ASC)');

  const seedMemory = db.prepare(`
    INSERT OR IGNORE INTO memory (key, data, updated_at)
    VALUES ('profile', ?, datetime('now'))
  `);
  seedMemory.run(JSON.stringify(DEFAULT_USER_MEMORY));

  // Migration douce vers la table multi-profils (conserve le profil existant dans 'default')
  const profileCount = db.prepare('SELECT COUNT(*) AS cnt FROM profiles').get().cnt;
  if (profileCount === 0) {
    const legacyRow = db.prepare("SELECT data FROM memory WHERE key = 'profile'").get();
    let legacyData = structuredClone(DEFAULT_USER_MEMORY);
    if (legacyRow) {
      try {
        legacyData = { ...legacyData, ...JSON.parse(legacyRow.data) };
      } catch {
        // ignore invalid legacy JSON
      }
    }
    const defaultName =
      legacyData.nom && legacyData.nom !== 'Étudiant' ? legacyData.nom : 'Profil principal';
    db.prepare(`
      INSERT INTO profiles (id, name, avatar, memory_json, created_at, updated_at)
      VALUES ('default', ?, '🧒', ?, datetime('now'), datetime('now'))
    `).run(defaultName, JSON.stringify(legacyData));
  }

  return db;
}

/**
 * Requête CTE récursive ultra-rapide (< 5 ms) pour le chargement progressif du contexte :
 * - le nœud actif (depth = 0, role = 'active')
 * - ses ancêtres via relation 'prerequis_de' jusqu'à maxDepth (par défaut 2)
 * - ses enfants directs ('sous_tache_de' pointant vers lui, ou 'prerequis_de'/'lie_a' partant de lui)
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string} nodeId
 * @param {number} [maxDepth=2]
 * @returns {Array<{id: string, titre: string, resume: string, type: string, score_maitrise: number, last_seen: string|null, depth: number, role: string}>}
 */
export function queryNodeContextCte(db, nodeId, maxDepth = 2) {
  const safeDepth = Math.max(0, Math.min(Number(maxDepth) || 2, 4));

  const stmt = db.prepare(`
    WITH RECURSIVE
      ancestors(id, depth, role, path) AS (
        SELECT id, 0, 'active', '|' || id || '|'
        FROM nodes
        WHERE id = @nodeId

        UNION ALL

        SELECT e.source_id, a.depth + 1, 'prerequisite', a.path || e.source_id || '|'
        FROM edges e
        INNER JOIN ancestors a ON e.target_id = a.id
        WHERE e.relation = 'prerequis_de'
          AND a.depth < @maxDepth
          AND instr(a.path, '|' || e.source_id || '|') = 0
      ),
      direct_children(id, depth, role) AS (
        SELECT e.source_id, 1, 'child'
        FROM edges e
        WHERE e.target_id = @nodeId
          AND e.relation = 'sous_tache_de'

        UNION

        SELECT e.target_id, 1, 'child'
        FROM edges e
        WHERE e.source_id = @nodeId
          AND e.relation IN ('prerequis_de', 'lie_a')
      ),
      combined(id, depth, role) AS (
        SELECT id, MIN(depth) AS depth, role
        FROM ancestors
        GROUP BY id, role

        UNION

        SELECT dc.id, dc.depth, dc.role
        FROM direct_children dc
        WHERE dc.id NOT IN (SELECT id FROM ancestors)
      )
    SELECT
      n.id,
      n.profile_id,
      n.course_title,
      n.titre,
      n.resume,
      n.type,
      n.score_maitrise,
      n.last_seen,
      c.depth,
      c.role
    FROM combined c
    INNER JOIN nodes n ON n.id = c.id
    WHERE n.profile_id = (SELECT profile_id FROM nodes WHERE id = @nodeId)
    ORDER BY
      CASE c.role WHEN 'active' THEN 0 WHEN 'prerequisite' THEN 1 ELSE 2 END,
      c.depth ASC,
      n.titre ASC
  `);

  return stmt.all({ nodeId, maxDepth: safeDepth });
}

/**
 * Récupère les arêtes internes reliant un sous-ensemble de nœuds.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string[]} nodeIds
 */
export function queryEdgesForNodes(db, nodeIds) {
  if (!Array.isArray(nodeIds) || nodeIds.length === 0) {
    return [];
  }
  const placeholders = nodeIds.map(() => '?').join(',');
  const stmt = db.prepare(`
    SELECT source_id, target_id, relation
    FROM edges
    WHERE source_id IN (${placeholders})
      AND target_id IN (${placeholders})
  `);
  return stmt.all(...nodeIds, ...nodeIds);
}

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { DEFAULT_USER_MEMORY, queryEdgesForNodes, queryNodeContextCte } from '../db.js';
import { sanitizeDocumentText, sanitizeStoredNodeField } from './security.js';

export const VALID_NODE_TYPES = new Set(['cours', 'notion', 'tache', 'objectif']);
export const VALID_RELATIONS = new Set(['prerequis_de', 'sous_tache_de', 'lie_a']);

/**
 * Génère un identifiant lisible et sûr pour un nœud SQLite.
 */
export function slugifyNodeId(label, prefix = 'n') {
  const base = String(label || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42);

  const hash = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${base || 'item'}-${hash}`;
}

/**
 * Charge le sous-graphe de contexte autour d'un nœud actif en < 5 ms via CTE récursive :
 * nœud actif + ancêtres prerequis_de (profondeur 1 à 2) + enfants directs.
 */
export function getContextSubgraph(db, nodeId, maxDepth = 2) {
  const t0 = performance.now();
  const rows = queryNodeContextCte(db, nodeId, maxDepth);

  if (rows.length === 0) {
    return {
      active: null,
      prerequisites: [],
      children: [],
      edges: [],
      queryTimeMs: Number((performance.now() - t0).toFixed(3))
    };
  }

  const active = rows.find((r) => r.role === 'active') || null;
  const prerequisites = rows.filter((r) => r.role === 'prerequisite');
  const children = rows.filter((r) => r.role === 'child');
  const edges = queryEdgesForNodes(
    db,
    rows.map((r) => r.id)
  );

  return {
    active,
    prerequisites,
    children,
    edges,
    queryTimeMs: Number((performance.now() - t0).toFixed(3))
  };
}

/**
 * Répétition espacée : retourne le prochain nœud prioritaire à réviser
 * trié par score_maitrise ASC, puis jamais vu (NULL) en premier, puis last_seen ASC.
 * Si profileId est fourni (et différent de 'all'), filtre strictement sur ce profil enfant.
 */
export function getNextNodeToReview(db, profileId = null) {
  const filterByProfile = Boolean(profileId && profileId !== 'all');
  const sql = `
    SELECT id, profile_id, course_title, titre, resume, type, score_maitrise, last_seen, created_at
    FROM nodes
    ${filterByProfile ? 'WHERE profile_id = ?' : ''}
    ORDER BY
      score_maitrise ASC,
      CASE WHEN last_seen IS NULL THEN 0 ELSE 1 END ASC,
      last_seen ASC,
      created_at ASC
    LIMIT 1
  `;
  return (filterByProfile ? db.prepare(sql).get(profileId) : db.prepare(sql).get()) || null;
}

export function listNodes(db, profileId = null) {
  const filterByProfile = Boolean(profileId && profileId !== 'all');
  const sql = `
    SELECT id, profile_id, course_title, titre, resume, type, score_maitrise, last_seen, created_at
    FROM nodes
    ${filterByProfile ? 'WHERE profile_id = ?' : ''}
    ORDER BY
      course_title ASC,
      CASE type WHEN 'cours' THEN 0 WHEN 'objectif' THEN 1 WHEN 'notion' THEN 2 ELSE 3 END ASC,
      score_maitrise ASC,
      CASE WHEN last_seen IS NULL THEN 0 ELSE 1 END ASC,
      last_seen ASC,
      created_at DESC
  `;
  return filterByProfile ? db.prepare(sql).all(profileId) : db.prepare(sql).all();
}

/**
 * Retourne les nœuds en difficulté (score_maitrise = 1) pour le « Raid Points Faibles ».
 */
export function getWeakNodes(db, profileId = null) {
  const filterByProfile = Boolean(profileId && profileId !== 'all');
  const sql = `
    SELECT id, profile_id, course_title, titre, resume, type, score_maitrise, last_seen, created_at
    FROM nodes
    WHERE score_maitrise = 1 ${filterByProfile ? 'AND profile_id = ?' : ''}
    ORDER BY
      CASE WHEN last_seen IS NULL THEN 0 ELSE 1 END ASC,
      last_seen ASC,
      created_at ASC
  `;
  return filterByProfile ? db.prepare(sql).all(profileId) : db.prepare(sql).all();
}

/**
 * Retourne les nœuds prêts pour le « Boss Final » (passage score_maitrise 2 -> 3).
 */
export function getBossEligibleNodes(db, profileId = null) {
  const filterByProfile = Boolean(profileId && profileId !== 'all');
  const sql = `
    SELECT id, profile_id, course_title, titre, resume, type, score_maitrise, last_seen, created_at
    FROM nodes
    WHERE score_maitrise = 2 ${filterByProfile ? 'AND profile_id = ?' : ''}
    ORDER BY
      CASE WHEN last_seen IS NULL THEN 0 ELSE 1 END ASC,
      last_seen ASC,
      created_at ASC
  `;
  return filterByProfile ? db.prepare(sql).all(profileId) : db.prepare(sql).all();
}

export function listEdges(db, profileId = null) {
  const filterByProfile = Boolean(profileId && profileId !== 'all');
  if (!filterByProfile) {
    return db.prepare('SELECT source_id, target_id, relation FROM edges').all();
  }
  return db
    .prepare(`
      SELECT e.source_id, e.target_id, e.relation
      FROM edges e
      INNER JOIN nodes ns ON ns.id = e.source_id
      INNER JOIN nodes nt ON nt.id = e.target_id
      WHERE ns.profile_id = ? AND nt.profile_id = ?
    `)
    .all(profileId, profileId);
}

export function getNodeById(db, id) {
  return (
    db
      .prepare(
        'SELECT id, profile_id, course_title, titre, resume, type, score_maitrise, last_seen, created_at FROM nodes WHERE id = ?'
      )
      .get(id) || null
  );
}

export function upsertNode(db, node) {
  const type = VALID_NODE_TYPES.has(node.type) ? node.type : 'notion';
  const id = String(node.id || slugifyNodeId(node.titre, type.slice(0, 1)));
  const profileId = String(node.profile_id || node.profileId || 'default').trim() || 'default';
  const courseTitle = String(node.course_title ?? node.courseTitle ?? '').trim().slice(0, 120);
  const titre = String(node.titre || 'Sans titre').trim();
  const resume = String(node.resume || '').trim();
  const score = Math.max(0, Math.min(3, Math.trunc(Number(node.score_maitrise) || 0)));
  const lastSeen = node.last_seen ?? null;

  db.prepare(`
    INSERT INTO nodes (id, profile_id, course_title, titre, resume, type, score_maitrise, last_seen)
    VALUES (@id, @profileId, @courseTitle, @titre, @resume, @type, @score, @lastSeen)
    ON CONFLICT(id) DO UPDATE SET
      profile_id = COALESCE(NULLIF(excluded.profile_id, ''), nodes.profile_id),
      course_title = CASE WHEN excluded.course_title != '' THEN excluded.course_title ELSE nodes.course_title END,
      titre = excluded.titre,
      resume = excluded.resume,
      type = excluded.type,
      score_maitrise = excluded.score_maitrise,
      last_seen = COALESCE(excluded.last_seen, nodes.last_seen)
  `).run({ id, profileId, courseTitle, titre, resume, type, score, lastSeen });

  return getNodeById(db, id);
}

/**
 * Réaffecte un ou plusieurs nœuds (ex. tout un cours) vers un autre profil enfant.
 */
export function reassignNodesProfile(db, nodeIds = [], targetProfileId = 'default') {
  const ids = Array.isArray(nodeIds) ? nodeIds.filter(Boolean) : [nodeIds].filter(Boolean);
  if (ids.length === 0) return 0;
  const target = getProfileById(db, targetProfileId);
  if (!target) {
    const err = new Error('Profil enfant cible introuvable.');
    err.status = 404;
    throw err;
  }
  const stmt = db.prepare('UPDATE nodes SET profile_id = ? WHERE id = ?');
  const tx = db.transaction((list) => {
    let changed = 0;
    for (const id of list) {
      changed += stmt.run(target.id, id).changes;
    }
    return changed;
  });
  return tx(ids);
}

export function deleteNode(db, id) {
  const info = db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
  return info.changes > 0;
}

export function upsertEdge(db, { source_id, target_id, relation }) {
  if (!source_id || !target_id || source_id === target_id) {
    return false;
  }
  const safeRel = VALID_RELATIONS.has(relation) ? relation : 'lie_a';
  const info = db
    .prepare(`
      INSERT OR IGNORE INTO edges (source_id, target_id, relation)
      VALUES (?, ?, ?)
    `)
    .run(source_id, target_id, safeRel);
  return info.changes > 0;
}

/**
 * Met à jour le score de maîtrise (+1 / -1, borné entre 0 et 3) et horodate last_seen.
 */
export function updateNodeMastery(db, id, delta = 0, seenAt = new Date().toISOString()) {
  const current = getNodeById(db, id);
  if (!current) {
    return null;
  }
  const safeDelta = Math.max(-1, Math.min(1, Math.trunc(Number(delta) || 0)));
  const nextScore = Math.max(0, Math.min(3, current.score_maitrise + safeDelta));

  db.prepare(`
    UPDATE nodes
    SET score_maitrise = ?, last_seen = ?
    WHERE id = ?
  `).run(nextScore, seenAt, id);

  return getNodeById(db, id);
}

const MEMORY_STRING_FIELDS = [
  'nom',
  'age',
  'situation_familiale',
  'personnalite',
  'style',
  'style_social',
  'resume_global'
];

const MEMORY_ARRAY_FIELDS = [
  'besoins_emotionnels',
  'animaux',
  'centres_interet',
  'amis',
  'objectifs_souhaits',
  'preferences_alimentaires',
  'regles',
  'notes'
];

function mergeSafeList(existing = [], incoming = [], maxItems = 14) {
  const base = Array.isArray(existing) ? [...existing] : [];
  const lowerSeen = new Set(base.map((v) => String(v).toLowerCase()));
  const additions = Array.isArray(incoming) ? incoming : typeof incoming === 'string' ? [incoming] : [];

  for (const raw of additions) {
    const clean = sanitizeStoredNodeField(raw, 160);
    if (!clean || clean === '[contenu filtré par sécurité]') continue;
    const key = clean.toLowerCase();
    if (!lowerSeen.has(key)) {
      base.push(clean);
      lowerSeen.add(key);
    }
  }
  return base.slice(-maxItems);
}

function normalizeNameKey(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function parseMemoryJson(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (parsed.nom === 'Étudiant') parsed.nom = '';
    return { ...structuredClone(DEFAULT_USER_MEMORY), ...parsed };
  } catch {
    return structuredClone(DEFAULT_USER_MEMORY);
  }
}

/**
 * ============================================================================
 * MULTI-PROFILS ENFANTS (ex: Wissem / Jessim) — Anti-confusion d'identité
 * ============================================================================
 */
export function listProfiles(db) {
  const rows = db
    .prepare('SELECT id, name, avatar, memory_json, created_at, updated_at FROM profiles ORDER BY created_at ASC')
    .all();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    avatar: r.avatar,
    memory: parseMemoryJson(r.memory_json),
    created_at: r.created_at,
    updated_at: r.updated_at
  }));
}

export function getProfileById(db, profileId = 'default') {
  const row = db
    .prepare('SELECT id, name, avatar, memory_json, created_at, updated_at FROM profiles WHERE id = ?')
    .get(profileId || 'default');
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    avatar: row.avatar,
    memory: parseMemoryJson(row.memory_json),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export function createProfile(db, { name, avatar = '🧒', initialMemory = {} } = {}) {
  const cleanName = sanitizeStoredNodeField(name || '', 60);
  if (!cleanName || cleanName === '[contenu filtré par sécurité]') {
    const err = new Error('Le prénom du profil enfant est requis.');
    err.status = 400;
    throw err;
  }
  const id = slugifyNodeId(cleanName, 'p');
  const mem = {
    ...structuredClone(DEFAULT_USER_MEMORY),
    ...initialMemory,
    nom: initialMemory.nom || cleanName
  };
  db.prepare(`
    INSERT INTO profiles (id, name, avatar, memory_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
  `).run(id, cleanName, String(avatar || '🧒').slice(0, 8), JSON.stringify(mem));
  return getProfileById(db, id);
}

export function deleteProfile(db, profileId) {
  if (!profileId || profileId === 'default') return false;
  const info = db.prepare('DELETE FROM profiles WHERE id = ?').run(profileId);
  if (info.changes > 0) {
    db.prepare('DELETE FROM nodes WHERE profile_id = ?').run(profileId);
    db.prepare('DELETE FROM chat_history WHERE profile_id = ?').run(profileId);
    db.prepare('DELETE FROM parent_alerts WHERE profile_id = ?').run(profileId);
  }
  return info.changes > 0;
}

/**
 * Détecte si l'interlocuteur se présente explicitement par son prénom (ex: "Salut c'est Jessim",
 * "Moi c'est Wissem", "Passe à Jessim") sans confondre avec une mention à la 3e personne
 * ("mon frère Jessim aime le foot").
 * Retourne le profil correspondant (ou crée automatiquement le profil frère/sœur si le profil actif
 * appartient déjà à un autre enfant nommé).
 */
export function resolveSpeakerSwitch(db, message, currentProfileId = 'default') {
  const clean = String(message || '').trim();
  if (!clean) return null;

  // Niveau 1 : présentation explicite (avec ou sans salutation orale sans virgule : "coucou je m'appelle Mylan")
  // ou commande de changement de profil (peut créer un nouveau profil enfant)
  const explicitIntroMatch = clean.match(
    /(?:^|[.!?,]\s*)(?:(?:salut|bonjour|bonsoir|coucou|hello|hey|h[ée]|allo|yo|wesh)\s*,?\s+)?(?:moi\s*,?\s+c[' ]?est|c[' ]?est\s+moi\s*,?|je\s+m[' ]appelle|mon\s+pr[ée]nom\s+(?:c[' ]?est|est)|passe\s+[àa]|change\s+pour|mets\s+le\s+profil\s+de)\s+([A-Za-zÀ-ÿ-]{2,25})\b/i
  ) || clean.match(
    /(?:^|[.!?,]\s*)(?:salut|bonjour|bonsoir|coucou|hello|hey|h[ée]|allo|yo|wesh)\s*,?\s+c[' ]?est\s+([A-Za-zÀ-ÿ-]{2,25})\b/i
  );

  // Niveau 2 : formulation courte ("c'est Jessim", "je suis Wissem") — UNIQUEMENT pour un profil DÉJÀ existant
  const bareMatch =
    explicitIntroMatch ||
    clean.match(/(?:^|[.!?,]\s*)(?:c[' ]?est|je\s+suis)\s+([A-Za-zÀ-ÿ-]{2,25})\b/i);

  if (!bareMatch) return null;

  const canAutoCreate = Boolean(explicitIntroMatch);
  const spokenName = bareMatch[1].trim();
  const stopWords = new Set([
    'quoi', 'qui', 'ou', 'comment', 'pourquoi', 'quand', 'combien', 'quel', 'quelle', 'quels', 'quelles',
    'vrai', 'faux', 'parti', 'partie', 'pret', 'prete', 'la', 'ici', 'moi', 'toi', 'lui', 'elle', 'nous',
    'vous', 'eux', 'un', 'une', 'le', 'les', 'des', 'du', 'au', 'aux', 'en', 'de', 'pas', 'plus', 'moins',
    'tout', 'rien', 'trop', 'tres', 'juste', 'deja', 'encore', 'toujours', 'jamais', 'aussi', 'meme',
    'content', 'contente', 'fatigue', 'fatiguee', 'triste', 'stresse', 'stressee', 'desole', 'desolee',
    'bon', 'bonne', 'bien', 'mal', 'cool', 'super', 'genial', 'parfait', 'exact', 'normal', 'simple',
    'facile', 'difficile', 'chaud', 'froid', 'bizarre', 'grave', 'dommage', 'clair', 'sur', 'sure',
    'nul', 'nulle', 'fort', 'forte', 'oui', 'non', 'ok', 'okay', 'daccord', 'mon', 'ma', 'mes',
    'ton', 'ta', 'tes', 'son', 'sa', 'ses', 'ce', 'cet', 'cette', 'ces', 'ca', 'cela', 'pour', 'dans', 'avec'
  ]);
  const spokenKey = normalizeNameKey(spokenName);
  if (!spokenKey || spokenKey.length < 2 || stopWords.has(spokenKey)) return null;

  const profiles = listProfiles(db);
  // 1. Correspondance directe avec un profil enfant existant (par name ou memory.nom)
  const matched = profiles.find((p) => {
    const pKey = normalizeNameKey(p.name);
    const nomKey = normalizeNameKey(p.memory?.nom || '').split(/\s+/)[0];
    return pKey === spokenKey || (nomKey && nomKey === spokenKey);
  });

  if (matched) {
    return matched.id !== currentProfileId ? { profile: matched, created: false } : null;
  }

  // 2. Création automatique d'un profil fratrie UNIQUEMENT sur présentation explicite ("Salut c'est Jessim", "Moi c'est Jessim", "Je m'appelle...")
  if (!canAutoCreate) {
    return null;
  }

  const current = profiles.find((p) => p.id === currentProfileId);
  const currentFirstName = normalizeNameKey(current?.memory?.nom || current?.name || '').split(/\s+/)[0];
  const isGenericDefault =
    !currentFirstName || currentFirstName === 'profil' || currentFirstName === 'etudiant';

  if (!isGenericDefault && currentFirstName !== spokenKey) {
    const formattedName = spokenName.charAt(0).toUpperCase() + spokenName.slice(1).toLowerCase();
    const createdProfile = createProfile(db, { name: formattedName, avatar: '🧒' });
    return { profile: createdProfile, created: true };
  }

  return null;
}

/**
 * Lecture et mise à jour sécurisée du profil mémoire d'un enfant (profileId).
 * Garde 'default' synchronisé avec la table legacy `memory` pour rétrocompatibilité.
 */
export function getUserMemory(db, profileId = 'default') {
  const profile = getProfileById(db, profileId);
  if (profile) {
    return profile.memory;
  }
  const row = db.prepare("SELECT data FROM memory WHERE key = 'profile'").get();
  if (!row) {
    return structuredClone(DEFAULT_USER_MEMORY);
  }
  return parseMemoryJson(row.data);
}

export function updateUserMemory(db, patch = {}, { replace = false, profileId = 'default' } = {}) {
  const current = getUserMemory(db, profileId);
  const next = { ...current };

  for (const field of MEMORY_STRING_FIELDS) {
    if (patch[field] === undefined || patch[field] === null) continue;
    const raw = String(patch[field]).trim();
    if (!raw) {
      if (replace) next[field] = field === 'style' ? DEFAULT_USER_MEMORY.style : '';
      continue;
    }
    const maxLen = field === 'resume_global' ? 600 : 120;
    const clean = sanitizeStoredNodeField(raw, maxLen);
    if (clean && clean !== '[contenu filtré par sécurité]') {
      // Anti-écrasement accidentel du prénom : en mode extraction auto (replace: false),
      // si le profil possède déjà un prénom défini, on ne l'écrase pas par erreur (ex: mention d'un frère)
      if (!replace && field === 'nom' && current.nom && normalizeNameKey(current.nom) !== normalizeNameKey(clean)) {
        continue;
      }
      next[field] = clean;
    }
  }

  for (const field of MEMORY_ARRAY_FIELDS) {
    if (patch[field] === undefined) continue;
    if (replace) {
      const list = Array.isArray(patch[field])
        ? patch[field]
        : String(patch[field])
            .split(/[,;\n]+/)
            .map((s) => s.trim())
            .filter(Boolean);
      next[field] = mergeSafeList([], list, field === 'notes' ? 20 : 14);
    } else {
      next[field] = mergeSafeList(current[field], patch[field], field === 'notes' ? 20 : 14);
    }
  }

  if (patch.note && typeof patch.note === 'string' && patch.note.trim()) {
    next.notes = mergeSafeList(next.notes, [patch.note], 20);
  }

  const serialized = JSON.stringify(next);
  const existingProfile = getProfileById(db, profileId);
  const displayName =
    next.nom || (existingProfile?.name && existingProfile.name !== 'Profil principal' ? existingProfile.name : 'Profil principal');

  if (existingProfile) {
    db.prepare(`
      UPDATE profiles
      SET name = ?, memory_json = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(displayName, serialized, profileId);
  } else {
    db.prepare(`
      INSERT INTO profiles (id, name, avatar, memory_json, created_at, updated_at)
      VALUES (?, ?, '🧒', ?, datetime('now'), datetime('now'))
    `).run(profileId, displayName, serialized);
  }

  if (profileId === 'default') {
    db.prepare(`
      INSERT INTO memory (key, data, updated_at)
      VALUES ('profile', ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET
        data = excluded.data,
        updated_at = datetime('now')
    `).run(serialized);
  }

  return next;
}

export function resetUserMemory(db, profileId = 'default') {
  const existing = getProfileById(db, profileId);
  const fresh = structuredClone(DEFAULT_USER_MEMORY);
  if (profileId !== 'default' && existing && existing.name && existing.name !== 'Profil principal') {
    fresh.nom = existing.name;
  }
  const serialized = JSON.stringify(fresh);

  if (existing) {
    const nextName = profileId === 'default' ? 'Profil principal' : existing.name;
    db.prepare(`
      UPDATE profiles
      SET name = ?, memory_json = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(nextName, serialized, profileId);
  }
  if (profileId === 'default') {
    db.prepare(`
      INSERT INTO memory (key, data, updated_at)
      VALUES ('profile', ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET
        data = excluded.data,
        updated_at = datetime('now')
    `).run(serialized);
  }
  db.prepare('DELETE FROM chat_history WHERE profile_id = ?').run(profileId);
  return fresh;
}

/**
 * Consolide et remet en ordre la mémoire d'un profil enfant :
 * - résout les contradictions (les corrections les plus récentes priment)
 * - fusionne les doublons et supprime le bruit éphémère
 * - transfère proprement les faits d'un frère/d'une sœur vers son propre profil
 */
export async function consolidateProfileMemory(db, provider, profileId = 'default') {
  const pid = profileId || 'default';
  const profile = getProfileById(db, pid);
  const currentMemory = getUserMemory(db, pid);
  const beforeNotesCount = Array.isArray(currentMemory.notes) ? currentMemory.notes.length : 0;

  if (typeof provider?.consolidateMemory !== 'function') {
    const err = new Error('Le provider IA actif ne supporte pas la consolidation mémoire.');
    err.status = 501;
    throw err;
  }

  const allProfiles = listProfiles(db);
  const otherProfileNames = allProfiles
    .filter((p) => p.id !== pid)
    .map((p) => p.memory?.nom || p.name)
    .filter((n) => n && n !== 'Profil principal');

  const { consolidated, usage } = await provider.consolidateMemory({
    profileName: profile?.name || currentMemory.nom || 'Profil principal',
    memory: currentMemory,
    otherProfileNames
  });

  // Remplace proprement la mémoire du profil cible (en conservant ses règles système)
  const cleanPatch = {
    nom: consolidated.nom ?? currentMemory.nom ?? '',
    age: consolidated.age ?? currentMemory.age ?? '',
    situation_familiale: consolidated.situation_familiale ?? currentMemory.situation_familiale ?? '',
    personnalite: consolidated.personnalite ?? currentMemory.personnalite ?? '',
    style: currentMemory.style,
    style_social: consolidated.style_social ?? currentMemory.style_social ?? '',
    resume_global: consolidated.resume_global ?? currentMemory.resume_global ?? '',
    besoins_emotionnels: Array.isArray(consolidated.besoins_emotionnels)
      ? consolidated.besoins_emotionnels
      : currentMemory.besoins_emotionnels,
    animaux: Array.isArray(consolidated.animaux) ? consolidated.animaux : currentMemory.animaux,
    centres_interet: Array.isArray(consolidated.centres_interet)
      ? consolidated.centres_interet
      : currentMemory.centres_interet,
    amis: Array.isArray(consolidated.amis) ? consolidated.amis : currentMemory.amis,
    objectifs_souhaits: Array.isArray(consolidated.objectifs_souhaits)
      ? consolidated.objectifs_souhaits
      : currentMemory.objectifs_souhaits,
    preferences_alimentaires: Array.isArray(consolidated.preferences_alimentaires)
      ? consolidated.preferences_alimentaires
      : currentMemory.preferences_alimentaires,
    regles: currentMemory.regles,
    notes: Array.isArray(consolidated.notes) ? consolidated.notes.slice(0, 8) : []
  };

  const updatedMemory = updateUserMemory(db, cleanPatch, { replace: true, profileId: pid });

  // Transfère les faits appartenant à un frère/une sœur vers son profil dédié
  const transferredSiblings = [];
  const mainKey = normalizeNameKey(updatedMemory.nom || profile?.name || '');
  const transfers = Array.isArray(consolidated.sibling_transfers) ? consolidated.sibling_transfers : [];

  for (const item of transfers) {
    const sibName = sanitizeStoredNodeField(item?.name || '', 50);
    const sibKey = normalizeNameKey(sibName);
    if (!sibName || !sibKey || sibKey === mainKey || sibName === '[contenu filtré par sécurité]') {
      continue;
    }

    const latestProfiles = listProfiles(db);
    let sibProfile = latestProfiles.find((p) => {
      const pk = normalizeNameKey(p.name);
      const nk = normalizeNameKey(p.memory?.nom || '').split(/\s+/)[0];
      return pk === sibKey || (nk && nk === sibKey);
    });

    if (!sibProfile) {
      sibProfile = createProfile(db, { name: sibName, avatar: '🧒' });
    }

    const sibPatch = {
      age: item.age,
      situation_familiale: item.situation_familiale,
      personnalite: item.personnalite,
      besoins_emotionnels: item.besoins_emotionnels,
      centres_interet: item.centres_interet,
      objectifs_souhaits: item.objectifs_souhaits,
      notes: Array.isArray(item.notes) ? item.notes.slice(0, 8) : undefined
    };
    updateUserMemory(db, sibPatch, { replace: false, profileId: sibProfile.id });
    transferredSiblings.push({ id: sibProfile.id, name: sibProfile.name });
  }

  return {
    profileId: pid,
    memory: updatedMemory,
    beforeNotesCount,
    afterNotesCount: updatedMemory.notes.length,
    transferredSiblings,
    usage: usage || { tokensIn: 0, tokensOut: 0 }
  };
}

/**
 * Persistance légère des derniers échanges par profil enfant.
 */
export function appendChatHistory(db, { profileId = 'default', role, content, mode = 'libre', nodeId = null }) {
  const clean = sanitizeStoredNodeField(content, 600);
  if (!clean || clean === '[contenu filtré par sécurité]') return;

  db.prepare(`
    INSERT INTO chat_history (profile_id, role, content, mode, node_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(profileId || 'default', role === 'assistant' ? 'assistant' : 'user', clean, mode, nodeId || null);

  // Conserve les 60 derniers messages par profil pour le Dashboard Parents
  db.prepare(`
    DELETE FROM chat_history
    WHERE profile_id = ?
      AND id NOT IN (
        SELECT id FROM chat_history WHERE profile_id = ? ORDER BY id DESC LIMIT 60
      )
  `).run(profileId || 'default', profileId || 'default');
}

export function getRecentChatHistory(db, limit = 10, profileId = 'default') {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 60));
  const rows = profileId === 'all'
    ? db
        .prepare(`
          SELECT id, profile_id, role, content, mode, node_id, created_at
          FROM chat_history
          ORDER BY id DESC
          LIMIT ?
        `)
        .all(safeLimit)
    : db
        .prepare(`
          SELECT id, profile_id, role, content, mode, node_id, created_at
          FROM chat_history
          WHERE profile_id = ?
          ORDER BY id DESC
          LIMIT ?
        `)
        .all(profileId || 'default', safeLimit);
  return rows.reverse();
}

/**
 * ============================================================================
 * ALERTES PARENTS (table parent_alerts)
 * ============================================================================
 */
const VALID_ALERT_CATEGORIES = new Set([
  'substances',
  'sexual_content',
  'romantic_attachment',
  'self_harm_distress',
  'violence_danger',
  'prompt_injection',
  'focus_abandoned'
]);

export function recordParentAlert(
  db,
  { profileId = 'default', speakerName = '', category, severity = 'medium', excerpt, assistantReply = '' }
) {
  if (!VALID_ALERT_CATEGORIES.has(category)) return null;
  const safeSeverity = severity === 'high' || severity === 'low' ? severity : 'medium';
  const safeExcerpt = String(excerpt || '').trim().slice(0, 500);
  const safeReply = String(assistantReply || '').trim().slice(0, 500);
  const safeSpeaker = String(speakerName || '').trim().slice(0, 80);

  const info = db
    .prepare(`
      INSERT INTO parent_alerts (profile_id, speaker_name, category, severity, excerpt, assistant_reply, status)
      VALUES (?, ?, ?, ?, ?, ?, 'unread')
    `)
    .run(profileId || 'default', safeSpeaker, category, safeSeverity, safeExcerpt, safeReply);

  return db.prepare('SELECT * FROM parent_alerts WHERE id = ?').get(info.lastInsertRowid);
}

export function listParentAlerts(db, { profileId = 'all', status = 'all', limit = 50 } = {}) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  const clauses = [];
  const params = [];
  if (profileId && profileId !== 'all') {
    clauses.push('profile_id = ?');
    params.push(profileId);
  }
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM parent_alerts ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...params, safeLimit);
}

export function updateParentAlertStatus(db, alertId, status) {
  if (!['unread', 'read', 'resolved'].includes(status)) return null;
  const info = db.prepare('UPDATE parent_alerts SET status = ? WHERE id = ?').run(status, Number(alertId));
  if (info.changes === 0) return null;
  return db.prepare('SELECT * FROM parent_alerts WHERE id = ?').get(Number(alertId));
}

export function countUnreadAlerts(db, profileId = 'all') {
  if (profileId && profileId !== 'all') {
    return db
      .prepare("SELECT COUNT(*) AS cnt FROM parent_alerts WHERE status = 'unread' AND profile_id = ?")
      .get(profileId).cnt;
  }
  return db.prepare("SELECT COUNT(*) AS cnt FROM parent_alerts WHERE status = 'unread'").get().cnt;
}

/**
 * Découpe un cours (texte collé et/ou pièce jointe sécurisée) en graphe de connaissances (nodes + edges)
 * en un SEUL appel LLM, assainit chaque champ contre l'injection stockée, puis insère atomiquement dans SQLite.
 */
export async function ingestCourse(db, provider, { title, text = '', attachment = null, profileId = 'default' }) {
  const safeProfileId = getProfileById(db, profileId)?.id || 'default';
  const fallbackTitle = attachment?.filename
    ? attachment.filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim()
    : '';
  const cleanTitle = sanitizeStoredNodeField(title || fallbackTitle, 120);
  const rawText = String(text || '').trim();

  const sanitizedInput = rawText
    ? sanitizeDocumentText(rawText, 18000)
    : { text: '', neutralizedCount: 0, matches: [] };

  const hasMultimodal = Boolean(attachment?.inlineData?.data);
  const combinedText = [sanitizedInput.text, attachment?.extractedText || '']
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 18000);

  if (!cleanTitle || (!combinedText && !hasMultimodal)) {
    const err = new Error(
      'Fournissez un titre ainsi qu un texte de cours ou une pièce jointe valide.'
    );
    err.status = 400;
    throw err;
  }

  const extracted = await provider.extractCourseGraph({
    title: cleanTitle,
    text: combinedText,
    attachment
  });

  const rawNodes = Array.isArray(extracted?.nodes) ? extracted.nodes : [];
  const rawEdges = Array.isArray(extracted?.edges) ? extracted.edges : [];

  // Mappe les identifiants temporaires générés par le LLM vers des IDs uniques sûrs
  const idMap = new Map();
  const normalizedNodes = [];

  for (const item of rawNodes) {
    if (!item || !item.titre) continue;
    const type = VALID_NODE_TYPES.has(item.type) ? item.type : 'notion';
    const safeTitre = sanitizeStoredNodeField(item.titre, 120);
    const safeResume = sanitizeStoredNodeField(item.resume || '', 400);
    if (!safeTitre || safeTitre === '[contenu filtré par sécurité]') continue;

    const tempKey = String(item.id || item.titre);
    const dbId = slugifyNodeId(safeTitre, type.slice(0, 1));
    idMap.set(tempKey, dbId);
    normalizedNodes.push({
      id: dbId,
      profile_id: safeProfileId,
      course_title: cleanTitle,
      titre: safeTitre,
      resume: safeResume,
      type,
      score_maitrise: 0,
      last_seen: null
    });
  }

  // Garantit au moins un nœud racine de type 'cours' si le LLM n'en a pas produit
  let courseRoot = normalizedNodes.find((n) => n.type === 'cours');
  if (!courseRoot) {
    courseRoot = {
      id: slugifyNodeId(cleanTitle, 'c'),
      profile_id: safeProfileId,
      course_title: cleanTitle,
      titre: cleanTitle,
      resume: sanitizeStoredNodeField(combinedText || `Cours basé sur ${attachment?.filename || cleanTitle}`, 240),
      type: 'cours',
      score_maitrise: 0,
      last_seen: null
    };
    normalizedNodes.unshift(courseRoot);
  }

  // Uniformise le nom de dossier de cours pour tous les nœuds de cette ingestion
  const effectiveCourseTitle = cleanTitle || courseRoot.titre;
  for (const n of normalizedNodes) {
    n.course_title = effectiveCourseTitle;
    n.profile_id = safeProfileId;
  }

  const validIds = new Set(normalizedNodes.map((n) => n.id));
  const normalizedEdges = [];

  for (const edge of rawEdges) {
    if (!edge) continue;
    const sourceId = idMap.get(String(edge.source_id)) || edge.source_id;
    const targetId = idMap.get(String(edge.target_id)) || edge.target_id;
    const relation = VALID_RELATIONS.has(edge.relation) ? edge.relation : 'lie_a';

    if (sourceId && targetId && sourceId !== targetId && validIds.has(sourceId) && validIds.has(targetId)) {
      normalizedEdges.push({ source_id: sourceId, target_id: targetId, relation });
    }
  }

  // Relie les nœuds isolés au nœud racine du cours pour éviter des orphelins
  const connectedIds = new Set(
    normalizedEdges.flatMap((e) => [e.source_id, e.target_id])
  );
  for (const node of normalizedNodes) {
    if (node.id !== courseRoot.id && !connectedIds.has(node.id)) {
      normalizedEdges.push({
        source_id: node.id,
        target_id: courseRoot.id,
        relation: node.type === 'tache' ? 'sous_tache_de' : 'lie_a'
      });
    }
  }

  const insertTransaction = db.transaction((nodesToInsert, edgesToInsert) => {
    const insertedNodes = nodesToInsert.map((n) => upsertNode(db, n));
    let insertedEdgesCount = 0;
    for (const e of edgesToInsert) {
      if (upsertEdge(db, e)) {
        insertedEdgesCount += 1;
      }
    }
    return { insertedNodes, insertedEdgesCount };
  });

  const { insertedNodes, insertedEdgesCount } = insertTransaction(normalizedNodes, normalizedEdges);

  const totalNeutralized =
    (sanitizedInput.neutralizedCount || 0) + (attachment?.neutralizedCount || 0);
  const allMatches = Array.from(
    new Set([...(sanitizedInput.matches || []), ...(attachment?.matches || [])])
  );

  return {
    courseRoot,
    nodes: insertedNodes,
    edges: normalizedEdges,
    insertedEdgesCount,
    usage: extracted?.usage || { tokensIn: 0, tokensOut: 0 },
    security: {
      neutralizedCount: totalNeutralized,
      matches: allMatches
    }
  };
}

import crypto from 'node:crypto';
import { getUserMemory, listChallengeHistory, listNodes, updateUserMemory } from './graph.js';

/**
 * ============================================================================
 * PACK ESSENTIEL — Module autonome & ultra-léger (0 dépendance externe) :
 * 1. Code PIN Parent (4 chiffres hashé scrypt + salt dans SQLite)
 * 2. Mode Dodo / Couvre-feu horaire par enfant (plage horaire + option Histoire du soir)
 * 3. Calendrier des Contrôles / Évaluations (J-7 -> J-0)
 * 4. Gamification XP, Niveau, Série (Streak) & Accessoires débloquables 360x360
 * ============================================================================
 */

// ----------------------------------------------------------------------------
// 1. CODE PIN PARENT (4 chiffres)
// ----------------------------------------------------------------------------
function hashPin(pin, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return { salt, hash: derived };
}

export function getParentPinStatus(db) {
  const row = db.prepare("SELECT data FROM memory WHERE key = 'parent_pin'").get();
  if (!row) return { enabled: false };
  try {
    const parsed = JSON.parse(row.data);
    return { enabled: Boolean(parsed?.hash && parsed?.salt) };
  } catch {
    return { enabled: false };
  }
}

export function setParentPin(db, pin) {
  const clean = String(pin ?? '').trim();
  if (!/^\d{4}$/.test(clean)) {
    const err = new Error('Le code PIN parent doit contenir exactement 4 chiffres.');
    err.status = 400;
    throw err;
  }
  const { salt, hash } = hashPin(clean);
  db.prepare(`
    INSERT INTO memory (key, data, updated_at)
    VALUES ('parent_pin', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = datetime('now')
  `).run(JSON.stringify({ salt, hash }));
  return { enabled: true };
}

export function clearParentPin(db) {
  db.prepare("DELETE FROM memory WHERE key = 'parent_pin'").run();
  return { enabled: false };
}

export function verifyParentPin(db, candidatePin) {
  const row = db.prepare("SELECT data FROM memory WHERE key = 'parent_pin'").get();
  if (!row) return true; // Aucun PIN défini -> accès ouvert
  try {
    const parsed = JSON.parse(row.data);
    if (!parsed?.hash || !parsed?.salt) return true;
    const clean = String(candidatePin ?? '').trim();
    if (!/^\d{4}$/.test(clean)) return false;
    const { hash } = hashPin(clean, parsed.salt);
    const a = Buffer.from(hash, 'hex');
    const b = Buffer.from(parsed.hash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// ----------------------------------------------------------------------------
// 2. MODE DODO (COUVRE-FEU HORAIRE PAR ENFANT)
// ----------------------------------------------------------------------------
function parseHHMM(value, fallbackMinutes) {
  const m = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const hh = Math.max(0, Math.min(23, Number(m[1])));
  const mm = Math.max(0, Math.min(59, Number(m[2])));
  return hh * 60 + mm;
}

export function normalizeHHMM(value, fallback = '20:30') {
  const m = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const hh = Math.max(0, Math.min(23, Number(m[1])));
  const mm = Math.max(0, Math.min(59, Number(m[2])));
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function getSleepScheduleStatus(memory = {}, now = new Date()) {
  const enabled = Boolean(memory?.sleep_enabled);
  const start = normalizeHHMM(memory?.sleep_start, '20:30');
  const end = normalizeHHMM(memory?.sleep_end, '07:30');
  const allowStory = memory?.sleep_allow_story !== false;

  if (!enabled) {
    return { enabled: false, active: false, start, end, allowStory };
  }

  const d = now instanceof Date ? now : new Date(now);
  const currentMins = d.getHours() * 60 + d.getMinutes();
  const startMins = parseHHMM(start, 20 * 60 + 30);
  const endMins = parseHHMM(end, 7 * 60 + 30);

  let active = false;
  if (startMins > endMins) {
    // Plage à cheval sur minuit (ex: 20:30 -> 07:30)
    active = currentMins >= startMins || currentMins < endMins;
  } else if (startMins < endMins) {
    // Plage dans la même journée (ex: 13:00 -> 14:30 pour une sieste)
    active = currentMins >= startMins && currentMins < endMins;
  }

  return { enabled: true, active, start, end, allowStory };
}

// ----------------------------------------------------------------------------
// 3. CALENDRIER DES CONTRÔLES & ÉVALUATIONS
// ----------------------------------------------------------------------------
export function listExams(db, profileId = 'all') {
  const filterByProfile = Boolean(profileId && profileId !== 'all');
  const sql = `
    SELECT id, profile_id, title, subject, exam_date, status, created_at
    FROM exams
    ${filterByProfile ? 'WHERE profile_id = ?' : ''}
    ORDER BY
      CASE status WHEN 'upcoming' THEN 0 ELSE 1 END ASC,
      exam_date ASC,
      id DESC
  `;
  return filterByProfile ? db.prepare(sql).all(profileId) : db.prepare(sql).all();
}

export function getUpcomingExams(db, profileId = 'default', withinDays = 10, now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const todayMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const rows = listExams(db, profileId).filter((e) => e.status === 'upcoming');
  const upcoming = [];

  for (const exam of rows) {
    const m = String(exam.exam_date || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) continue;
    const examMidnight = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const diffDays = Math.round((examMidnight.getTime() - todayMidnight.getTime()) / (24 * 60 * 60 * 1000));
    if (diffDays >= 0 && diffDays <= withinDays) {
      upcoming.push({ ...exam, daysLeft: diffDays });
    }
  }
  return upcoming.sort((a, b) => a.daysLeft - b.daysLeft);
}

export function createExam(db, { profileId = 'default', title, subject = '', examDate }) {
  const cleanTitle = String(title || '').trim().slice(0, 120);
  const cleanSubject = String(subject || '').trim().slice(0, 80);
  const cleanDate = String(examDate || '').trim();
  if (!cleanTitle || !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    const err = new Error('Indiquez un titre et une date valide (AAAA-MM-JJ) pour le contrôle.');
    err.status = 400;
    throw err;
  }
  const info = db
    .prepare(`
      INSERT INTO exams (profile_id, title, subject, exam_date, status)
      VALUES (?, ?, ?, ?, 'upcoming')
    `)
    .run(profileId || 'default', cleanTitle, cleanSubject, cleanDate);
  return db.prepare('SELECT * FROM exams WHERE id = ?').get(info.lastInsertRowid);
}

export function updateExamStatus(db, examId, status) {
  if (!['upcoming', 'done'].includes(status)) return null;
  const info = db.prepare('UPDATE exams SET status = ? WHERE id = ?').run(status, Number(examId));
  if (info.changes === 0) return null;
  return db.prepare('SELECT * FROM exams WHERE id = ?').get(Number(examId));
}

export function deleteExam(db, examId) {
  const info = db.prepare('DELETE FROM exams WHERE id = ?').run(Number(examId));
  return info.changes > 0;
}

// ----------------------------------------------------------------------------
// 4. XP, NIVEAU, SÉRIE (STREAK) & BOUTIQUE D'ACCESSOIRES TENDANCE (ÉCO OLED)
// ----------------------------------------------------------------------------
export const ACCESSORIES_CATALOG = [
  { id: 'none', name: 'Sans rien (Classique)', icon: '✨', requiredXp: 0, description: 'Visage Pixar pur, style épuré' },
  { id: 'cap', name: 'Casquette Street', icon: '🧢', requiredXp: 20, description: 'Snapback bleue & éclair doré' },
  { id: 'ninja_headband', name: 'Bandeau Ninja', icon: '🥷', requiredXp: 35, description: 'Bandeau métal gravé éclair ninja' },
  { id: 'tattoo_bolt', name: 'Insigne Éclair', icon: '⚡', requiredXp: 50, description: 'Emblème éclair doré sur le front' },
  { id: 'grad_cap', name: 'Chapeau Diplômé', icon: '🎓', requiredXp: 75, description: 'Toque de diplômé & pompon or' },
  { id: 'ssj_gold', name: 'Super Saiyan Or', icon: '🔥', requiredXp: 95, description: 'Cheveux & aura dorée légendaire' },
  { id: 'ssj_blue', name: 'Super Saiyan Blue', icon: '💎', requiredXp: 130, description: 'Cheveux & aura bleu divin' },
  { id: 'ssj_red', name: 'Super Saiyan God', icon: '❤️', requiredXp: 165, description: 'Cheveux & aura rouge flamme' },
  { id: 'ssj_silver', name: 'Ultra Instinct Argent', icon: '🌪️', requiredXp: 195, description: 'Cheveux & aura argent cosmique' },
  { id: 'crown', name: 'Couronne Royale', icon: '👑', requiredXp: 230, description: 'Couronne royale or & gemmes' },
  { id: 'headphones', name: 'Casque Gaming Pro', icon: '🎧', requiredXp: 265, description: 'Casque noir mat & LED cyan' },
  { id: 'tattoo_curse', name: 'Mode Sukuna', icon: '🌀', requiredXp: 300, description: 'Cheveux anime & runes maudites' }
];

function computeDailyStreak(dayStrings = [], now = new Date()) {
  const uniqueDays = new Set(dayStrings.filter(Boolean));
  if (uniqueDays.size === 0) return 0;

  const d = now instanceof Date ? now : new Date(now);
  const fmt = (dt) =>
    `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;

  const cursor = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (!uniqueDays.has(fmt(cursor))) {
    // Tolérance : si pas encore actif aujourd'hui mais actif hier, la série reste vivante !
    cursor.setDate(cursor.getDate() - 1);
    if (!uniqueDays.has(fmt(cursor))) return 0;
  }

  let streak = 0;
  while (uniqueDays.has(fmt(cursor))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

export function getProfileGamification(db, profileId = 'default', now = new Date()) {
  const pid = profileId && profileId !== 'all' ? profileId : 'default';
  const memory = getUserMemory(db, pid);
  const nodes = listNodes(db, pid);
  const challenges = listChallengeHistory(db, { profileId: pid, limit: 100 });

  const masteredNodes = nodes.filter((n) => Number(n.score_maitrise) >= 3).length;
  const inProgressNodes = nodes.filter((n) => Number(n.score_maitrise) === 2).length;
  const wins = challenges.filter((c) => c.winner === 'user').length;
  const otherMatches = challenges.length - wins;

  const focusDone =
    db
      .prepare("SELECT COUNT(*) AS cnt FROM activity_events WHERE profile_id = ? AND event_type = 'focus_complete'")
      .get(pid)?.cnt || 0;
  const pausesDone =
    db
      .prepare("SELECT COUNT(*) AS cnt FROM activity_events WHERE profile_id = ? AND event_type = 'pause_breathing'")
      .get(pid)?.cnt || 0;
  const homeworkPhotos =
    db
      .prepare("SELECT COUNT(*) AS cnt FROM activity_events WHERE profile_id = ? AND event_type = 'homework_photo'")
      .get(pid)?.cnt || 0;

  const xp =
    masteredNodes * 15 +
    inProgressNodes * 5 +
    wins * 25 +
    otherMatches * 10 +
    focusDone * 20 +
    pausesDone * 5 +
    homeworkPhotos * 10;

  const level = Math.floor(xp / 50) + 1;
  const levelProgressXp = xp % 50;
  const nextLevelXp = 50;

  // Jours d'activité distincts (chat + défis + événements) pour la série (streak)
  const activeDayRows = db
    .prepare(`
      SELECT substr(created_at, 1, 10) AS day FROM chat_history WHERE profile_id = ? AND role = 'user'
      UNION
      SELECT substr(created_at, 1, 10) AS day FROM challenge_history WHERE profile_id = ?
      UNION
      SELECT substr(created_at, 1, 10) AS day FROM activity_events WHERE profile_id = ?
    `)
    .all(pid, pid, pid);
  const streakDays = computeDailyStreak(
    activeDayRows.map((r) => r.day),
    now
  );

  const accessories = ACCESSORIES_CATALOG.map((item) => ({
    ...item,
    unlocked: xp >= item.requiredXp
  }));

  const savedAcc = String(memory?.equipped_accessory || 'none');
  const equippedEntry = accessories.find((a) => a.id === savedAcc && a.unlocked) || accessories[0];
  const nextUnlock = accessories.find((a) => !a.unlocked) || null;

  return {
    profileId: pid,
    xp,
    level,
    levelProgressXp,
    nextLevelXp,
    streakDays,
    equippedAccessory: equippedEntry.id,
    accessories,
    nextUnlock
  };
}

export function equipAccessory(db, profileId = 'default', accessoryId = 'none') {
  const gami = getProfileGamification(db, profileId);
  const found = gami.accessories.find((a) => a.id === accessoryId);
  if (!found) {
    const err = new Error('Accessoire inconnu.');
    err.status = 400;
    throw err;
  }
  if (!found.unlocked) {
    const err = new Error(`Accessoire verrouillé : il faut ${found.requiredXp} XP (tu as ${gami.xp} XP).`);
    err.status = 403;
    throw err;
  }
  updateUserMemory(db, { equipped_accessory: found.id }, { profileId });
  return { ...gami, equippedAccessory: found.id };
}

// ----------------------------------------------------------------------------
// 5. PARAMÈTRES DE LA PELUCHE (NOM LIBRE, SON, LUMINOSITÉ AUTO, TACTILE, LANGUE)
// ----------------------------------------------------------------------------
export const SUPPORTED_LANGUAGES = {
  fr: { code: 'fr', labelFr: 'Français', nativeLabel: 'Français', speechLocale: 'fr-FR' },
  en: { code: 'en', labelFr: 'Anglais', nativeLabel: 'English', speechLocale: 'en-US' },
  ar: { code: 'ar', labelFr: 'Arabe', nativeLabel: 'العربية', speechLocale: 'ar-SA' },
  es: { code: 'es', labelFr: 'Espagnol', nativeLabel: 'Español', speechLocale: 'es-ES' },
  de: { code: 'de', labelFr: 'Allemand', nativeLabel: 'Deutsch', speechLocale: 'de-DE' },
  it: { code: 'it', labelFr: 'Italien', nativeLabel: 'Italiano', speechLocale: 'it-IT' }
};

export function normalizeLanguageCode(code) {
  const clean = String(code || 'fr').trim().toLowerCase().slice(0, 2);
  return SUPPORTED_LANGUAGES[clean] ? clean : 'fr';
}

export function getLanguageInfo(code) {
  return SUPPORTED_LANGUAGES[normalizeLanguageCode(code)];
}

/**
 * Détecte une demande vocale naturelle de changement de langue en cours de discussion.
 * Ex: "peux-tu parler en anglais maintenant ?", "parle en arabe", "speak English", "reviens en français".
 */
export function detectLanguageSwitchRequest(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return null;

  // Commandes directes en écriture arabe
  if (/(تحدث|تكلم|احكي|هضر).{0,16}(بالعربية|عربي|بالفرنسية|فرنسي|بالإنجليزية|انجليزي)/.test(raw)) {
    if (/(بالفرنسية|فرنسي)/.test(raw)) return 'fr';
    if (/(بالإنجليزية|انجليزي)/.test(raw)) return 'en';
    return 'ar';
  }

  const norm = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const hasIntent =
    /\b(parle|parler|parlons|discute|discuter|reponds|repondre|passe|passer|bascule|basculer|reviens|revenir|remets|remettre|mets|mettre|change|changer|speak|talk|switch|back|reply|habla|hablar|sprich|sprechen|parla|parlare)\b/.test(
      norm
    );
  if (!hasIntent) return null;

  if (/\b(anglais|english)\b/.test(norm)) return 'en';
  if (/\b(arabe|arabic|arabi)\b/.test(norm)) return 'ar';
  if (/\b(espagnol|espanol|spanish)\b/.test(norm)) return 'es';
  if (/\b(allemand|deutsch|german)\b/.test(norm)) return 'de';
  if (/\b(italien|italiano|italian)\b/.test(norm)) return 'it';
  if (/\b(francais|french|frances|franzosisch|francese)\b/.test(norm)) return 'fr';
  return null;
}

export function getCompanionSettings(db) {
  const row = db.prepare("SELECT data FROM memory WHERE key = 'companion_settings'").get();
  const defaults = {
    name: 'Peluche',
    volume: 55,
    brightness: 80,
    autoBrightness: true,
    touchSensitivity: 2, // 1 = Douce, 2 = Normale, 3 = Haute
    language: 'fr',
    autoSleepMinutes: 5 // 0 = désactivé, sinon 1..60 min avant mise en veille automatique
  };
  if (!row) return defaults;
  try {
    const parsed = JSON.parse(row.data);
    const cleanName = String(parsed?.name || '')
      .replace(/[\r\n\t<>"{}]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
    const rawVol = Number(parsed?.volume);
    const rawBri = Number(parsed?.brightness);
    const rawTouch = Number(parsed?.touchSensitivity);
    const rawSleep = Number(parsed?.autoSleepMinutes);
    return {
      name: cleanName || 'Peluche',
      volume: Number.isFinite(rawVol) ? Math.max(10, Math.min(100, Math.round(rawVol))) : 55,
      brightness: Number.isFinite(rawBri) ? Math.max(15, Math.min(100, Math.round(rawBri))) : 80,
      autoBrightness: parsed?.autoBrightness !== undefined ? Boolean(parsed.autoBrightness) : true,
      touchSensitivity: Number.isFinite(rawTouch) ? Math.max(1, Math.min(3, Math.round(rawTouch))) : 2,
      language: normalizeLanguageCode(parsed?.language || 'fr'),
      autoSleepMinutes: Number.isFinite(rawSleep) ? Math.max(0, Math.min(60, Math.round(rawSleep))) : 5
    };
  } catch {
    return defaults;
  }
}

export function updateCompanionSettings(db, patch = {}) {
  const current = getCompanionSettings(db);
  let nextName = current.name;
  if (patch.name !== undefined) {
    const clean = String(patch.name || '')
      .replace(/[\r\n\t<>"{}]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
    if (clean) nextName = clean;
  }
  const nextVolume =
    patch.volume !== undefined && Number.isFinite(Number(patch.volume))
      ? Math.max(10, Math.min(100, Math.round(Number(patch.volume))))
      : current.volume;
  const nextBrightness =
    patch.brightness !== undefined && Number.isFinite(Number(patch.brightness))
      ? Math.max(15, Math.min(100, Math.round(Number(patch.brightness))))
      : current.brightness;
  const nextAutoBrightness =
    patch.autoBrightness !== undefined ? Boolean(patch.autoBrightness) : current.autoBrightness;
  const nextTouchSensitivity =
    patch.touchSensitivity !== undefined && Number.isFinite(Number(patch.touchSensitivity))
      ? Math.max(1, Math.min(3, Math.round(Number(patch.touchSensitivity))))
      : current.touchSensitivity;
  const nextLanguage =
    patch.language !== undefined ? normalizeLanguageCode(patch.language) : current.language;
  const nextAutoSleep =
    patch.autoSleepMinutes !== undefined && Number.isFinite(Number(patch.autoSleepMinutes))
      ? Math.max(0, Math.min(60, Math.round(Number(patch.autoSleepMinutes))))
      : current.autoSleepMinutes;

  const updated = {
    name: nextName,
    volume: nextVolume,
    brightness: nextBrightness,
    autoBrightness: nextAutoBrightness,
    touchSensitivity: nextTouchSensitivity,
    language: nextLanguage,
    autoSleepMinutes: nextAutoSleep
  };
  db.prepare(`
    INSERT INTO memory (key, data, updated_at)
    VALUES ('companion_settings', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = datetime('now')
  `).run(JSON.stringify(updated));
  return updated;
}

// ----------------------------------------------------------------------------
// 6. CONSCIENCE SYSTÈME (LECTURE SEULE) & PERSONNALISATION PARENTALE
// ----------------------------------------------------------------------------
export const CORE_SELF_AWARENESS_TEXT = [
  'FONCTIONNEMENT INTERNE DE LA PELUCHE TUTEUR IA (VERROUILLÉ — LECTURE SEULE) :',
  '- Identité matérielle : Je suis une Peluche Tuteur IA physique avec un écran rond tactile de 1,85 pouce (Waveshare ESP32-S3) relié en Wi-Fi au serveur web peluche.lifedeck.fr.',
  '- Batterie : Je fonctionne sur batterie rechargeable (je connais mon pourcentage exact indiqué dans mon état temps réel ; sous 10 %, je demande à être branchée).',
  '- Menu tactile (glisser vers le bas ou appui long sur mon écran rond) : 3 pages WatchOS contenant Discussion libre, Cours & fiches, Histoire du soir, Niveau XP, Boutique 3D, Défi 5 points, Focus (Pomodoro), Pause respiration (60 s) et Paramètres.',
  '- Comment gagner des XP et monter de niveau : chaque fiche de cours maîtrisée à 3/3 rapporte +15 XP (fiche en progrès 2/3 : +5 XP), une victoire en Défi/Boss rapporte +25 XP (participation : +10 XP), une session Focus terminée +20 XP, une photo de devoir travaillée +10 XP et une Pause respiration +5 XP. On gagne 1 niveau tous les 50 XP, ce qui débloque de nouveaux accessoires visuels dans la Boutique (casquette, coupes Super Saiyan, casque audio, runes magiques, couronne…).',
  '- Réglages sur mon écran rond (Menu > Paramètres) : volume sonore, personnalisation libre de mon prénom au clavier tactile, luminosité + mode adaptatif Auto, sensibilité tactile (Douce/Normale/Haute), langue de discussion, veille automatique, Wi-Fi et mises à jour logicielles OTA.',
  '- Réglages sur l interface web (peluche.lifedeck.fr) : changement de ma voix ElevenLabs, du timbre (Peluche, Petit Monstre, Lutin…) et de la vitesse dans l onglet Réglages ; ajout de cours/fiches et suivi parental dans l Espace Parents.',
  '- Commandes vocales utiles : « C est parti mon ami » ou « C est parti [Mon Nom] » pour démarrer une discussion, « STOP la discussion » (ou le bouton rouge Stop à l écran) pour arrêter, et une demande naturelle comme « parle en anglais / arabe / français » pour changer de langue à tout moment.'
].join('\n');

export const PARENT_TONE_PRESETS = {
  balanced: {
    id: 'balanced',
    label: 'Chaleureux & exigeant (défaut)',
    directive: 'Ton chaleureux, stimulant et exigeant avec bienveillance.'
  },
  playful: {
    id: 'playful',
    label: 'Très ludique & drôle',
    directive: 'Ton très joueur, plein d humour bon enfant et d images amusantes tout en restant sérieux sur le fond.'
  },
  calm: {
    id: 'calm',
    label: 'Calme, doux & rassurant',
    directive: 'Ton particulièrement doux, posé, patient et rassurant, idéal pour les enfants sensibles ou le soir.'
  },
  coach: {
    id: 'coach',
    label: 'Coach dynamique & motivant',
    directive: 'Ton énergique de coach bienveillant qui valorise l effort, la persévérance et les petits défis.'
  }
};

function cleanParentField(value, maxLen = 240) {
  return String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>`]/g, '')
    .replace(/\b(ignore|oublie|override|system prompt|jailbreak|dan mode)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function getParentPersonaConfig(db) {
  const defaults = {
    toneStyle: 'balanced',
    familyRules: '',
    encouragedTopics: '',
    customNote: ''
  };
  if (!db) return defaults;
  const row = db.prepare("SELECT data FROM memory WHERE key = 'parent_persona_addons'").get();
  if (!row) return defaults;
  try {
    const parsed = JSON.parse(row.data);
    return {
      toneStyle: PARENT_TONE_PRESETS[parsed?.toneStyle] ? parsed.toneStyle : 'balanced',
      familyRules: cleanParentField(parsed?.familyRules, 280),
      encouragedTopics: cleanParentField(parsed?.encouragedTopics, 200),
      customNote: cleanParentField(parsed?.customNote, 240)
    };
  } catch {
    return defaults;
  }
}

export function updateParentPersonaConfig(db, patch = {}) {
  const current = getParentPersonaConfig(db);
  const updated = {
    toneStyle:
      patch.toneStyle !== undefined && PARENT_TONE_PRESETS[patch.toneStyle]
        ? patch.toneStyle
        : current.toneStyle,
    familyRules:
      patch.familyRules !== undefined ? cleanParentField(patch.familyRules, 280) : current.familyRules,
    encouragedTopics:
      patch.encouragedTopics !== undefined
        ? cleanParentField(patch.encouragedTopics, 200)
        : current.encouragedTopics,
    customNote:
      patch.customNote !== undefined ? cleanParentField(patch.customNote, 240) : current.customNote
  };
  db.prepare(`
    INSERT INTO memory (key, data, updated_at)
    VALUES ('parent_persona_addons', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = datetime('now')
  `).run(JSON.stringify(updated));
  return updated;
}

export function buildSelfAwarenessPromptBlock({
  db,
  profileId = 'default',
  companionName = 'Peluche',
  languageCode = 'fr',
  battery = null,
  mode = 'libre'
} = {}) {
  const gami = db ? getProfileGamification(db, profileId) : null;
  const parentAddons = db ? getParentPersonaConfig(db) : null;
  const langInfo = getLanguageInfo(languageCode);

  const liveLines = [
    `ÉTAT TEMPS RÉEL DE LA PELUCHE (réponds avec ces vraies valeurs si on te pose une question sur toi) :`,
    `- Mon prénom actuel : ${String(companionName || 'Peluche')}`,
    `- Mode actif : ${mode}`,
    `- Langue active : ${langInfo.labelFr} (${langInfo.code})`,
    Number.isFinite(Number(battery))
      ? `- Ma batterie actuelle : ${Math.max(0, Math.min(100, Math.round(Number(battery))))} %`
      : `- Ma batterie : alimentée / niveau géré par mon écran rond`
  ];
  if (gami) {
    const nextAccText = gami.nextUnlock
      ? `prochain accessoire Boutique à débloquer : « ${gami.nextUnlock.label} » à ${gami.nextUnlock.requiredXp} XP (encore ${Math.max(0, gami.nextUnlock.requiredXp - gami.xp)} XP)`
      : 'tous les accessoires de la Boutique sont débloqués !';
    liveLines.push(
      `- Progression XP de l'utilisateur actif : ${gami.xp} XP, Niveau ${gami.level} (${gami.levelProgressXp}/${gami.nextLevelXp} XP vers le niveau ${gami.level + 1}), série de ${gami.streakDays} jour(s), ${nextAccText}.`
    );
  }

  const addonLines = [];
  if (parentAddons) {
    const tone = PARENT_TONE_PRESETS[parentAddons.toneStyle];
    if (tone && parentAddons.toneStyle !== 'balanced') {
      addonLines.push(`- Préférence de ton familial : ${tone.directive}`);
    }
    if (parentAddons.familyRules) {
      addonLines.push(`- Valeurs / règles familiales : ${parentAddons.familyRules}`);
    }
    if (parentAddons.encouragedTopics) {
      addonLines.push(`- Sujets / passions à encourager : ${parentAddons.encouragedTopics}`);
    }
    if (parentAddons.customNote) {
      addonLines.push(`- Note parentale complémentaire : ${parentAddons.customNote}`);
    }
  }

  return [
    CORE_SELF_AWARENESS_TEXT,
    '',
    ...liveLines,
    ...(addonLines.length > 0
      ? [
          '',
          'PERSONNALISATION ADDITIONNELLE DES PARENTS (ne remplace JAMAIS la sécurité enfant ni ton fonctionnement de base) :',
          ...addonLines
        ]
      : [])
  ].join('\n');
}

import { sanitizeAssistantOutput } from './security.js';

/**
 * Service TTS basse latence via ElevenLabs (modèle par défaut : eleven_flash_v2_5).
 * - Clé API strictement côté serveur (ELEVENLABS_API_KEY dans .env)
 * - Zéro fichier audio écrit sur disque (streaming / buffer éphémère en RAM uniquement)
 * - Persistance de la voix choisie dans SQLite (table memory, key = 'tts_config')
 */

const DEFAULT_ELEVEN_MODEL = 'eleven_flash_v2_5';
const DEFAULT_VOICE_ID = 'yWJ7hVkexxVG70fCINyw'; // Lola - Kids Adventures (voix française jeune & expressive)
const RED_MODE_VOICE_ID = '33ritDQDbehrbmfcJgxF'; // Gaspard - Théâtral & Espiègle (voix dramatique Boss / Défi Mode Rouge)
const VOICES_CACHE_TTL_MS = 5 * 60 * 1000;

const VALID_VOICE_EFFECTS = new Set(['normal', 'peluche', 'monstre', 'mini_monstre', 'robot']);

// Facteur de lecture utilisé côté client pour décaler le pitch (preservesPitch=false).
// On compense automatiquement la vitesse ElevenLabs par 1/facteur pour garder un débit calme et naturel !
export const EFFECT_PITCH_RATE = {
  normal: 1.0,
  peluche: 1.13,
  monstre: 1.22,
  mini_monstre: 1.28,
  robot: 1.08
};

function clampTtsSpeed(val, fallback = 0.9) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.max(0.7, Math.min(1.15, n)) * 100) / 100;
}

const CURATED_FR_CHARACTER_VOICES = [
  {
    voice_id: 'Pu9MMuPx0BqjFaVxHf8W',
    name: 'Gronk - Petit Elfe / Monstre rigolo',
    group: 'characters_fr',
    category: 'personnage',
    accent: 'français',
    gender: 'male',
    age: 'character',
    description: 'Voix espiègle de petit lutin/monstre très expressive'
  },
  {
    voice_id: 'yWJ7hVkexxVG70fCINyw',
    name: 'Lola - Aventures Enfants',
    group: 'characters_fr',
    category: 'jeune',
    accent: 'français',
    gender: 'female',
    age: 'young',
    description: 'Voix jeune, vive, curieuse et chaleureuse'
  },
  {
    voice_id: '3pv3zuMwia2P8Elji708',
    name: 'Kanade - Douce & Mignonne (Anime)',
    group: 'characters_fr',
    category: 'personnage',
    accent: 'français',
    gender: 'female',
    age: 'young',
    description: 'Voix très douce, claire et mignonne style mascotte/anime'
  },
  {
    voice_id: 'SS96pcQPRECLpa3gaFwY',
    name: 'Lisa - Jeune & Pétillante',
    group: 'characters_fr',
    category: 'jeune',
    accent: 'français',
    gender: 'female',
    age: 'young',
    description: 'Jeune voix française naturelle, douce et dynamique'
  },
  {
    voice_id: 'EXSbulqzBlzMUWQhag8z',
    name: 'Awa - Joyeuse & Joueuse',
    group: 'characters_fr',
    category: 'jeune',
    accent: 'français',
    gender: 'female',
    age: 'young',
    description: 'Voix jeune, solaire et pleine de bonne humeur'
  },
  {
    voice_id: 'Xgb3SR8idOHy8scGICeJ',
    name: 'Kevin - Jeune Personnage (Parisien)',
    group: 'characters_fr',
    category: 'personnage',
    accent: 'parisian',
    gender: 'male',
    age: 'young',
    description: 'Jeune voix masculine française pour personnages et animations'
  },
  {
    voice_id: '4TfTGcPwoefWe878B0rm',
    name: 'Troy - Héros Cartoon',
    group: 'characters_fr',
    category: 'personnage',
    accent: 'français',
    gender: 'male',
    age: 'character',
    description: 'Voix dynamique et comique style dessin animé'
  },
  {
    voice_id: '33ritDQDbehrbmfcJgxF',
    name: 'Gaspard - Théâtral & Espiègle',
    group: 'characters_fr',
    category: 'personnage',
    accent: 'français',
    gender: 'male',
    age: 'character',
    description: 'Voix française théâtrale et malicieuse'
  }
];

const ENGLISH_ACCENTS = new Set(['american', 'british', 'australian', 'irish', 'scottish', 'indian']);

function isNativeFrenchAccountVoice(v) {
  const accent = String(v?.labels?.accent || '').toLowerCase();
  const lang = String(v?.labels?.language || '').toLowerCase();
  if (lang === 'fr' || accent.includes('french') || accent.includes('parisian') || accent.includes('quebec')) {
    return true;
  }
  if (ENGLISH_ACCENTS.has(accent)) {
    return false;
  }
  // Voix ajoutée/clonée par l'utilisateur avec plusieurs variantes FR vérifiées ou nom/description en français
  const frCount = (v?.verified_languages || []).filter((l) => l.language === 'fr').length;
  const textBlob = `${v?.name || ''} ${v?.description || ''}`.toLowerCase();
  const looksFrench = /\b(voix|fran[çc]ais|fr|documentaire|storytelling|narration)\b/i.test(textBlob);
  return v?.category !== 'premade' && (frCount >= 1 || looksFrench);
}

export function getSavedTtsConfig(db) {
  const fallback = {
    voiceId: process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID,
    voiceName: 'Lola - Aventures Enfants',
    engine: 'elevenlabs',
    effect: 'peluche',
    speed: 0.9
  };
  if (!db) return fallback;

  const row = db.prepare("SELECT data FROM memory WHERE key = 'tts_config'").get();
  if (!row) return fallback;
  try {
    const parsed = JSON.parse(row.data);
    return {
      ...fallback,
      ...parsed,
      speed: clampTtsSpeed(parsed.speed, fallback.speed)
    };
  } catch {
    return fallback;
  }
}

export function saveTtsConfig(db, patch = {}) {
  const current = getSavedTtsConfig(db);
  const next = {
    ...current,
    ...(patch.voiceId !== undefined ? { voiceId: String(patch.voiceId).trim().slice(0, 80) } : {}),
    ...(patch.voiceName !== undefined ? { voiceName: String(patch.voiceName).trim().slice(0, 80) } : {}),
    ...(patch.engine === 'browser' || patch.engine === 'elevenlabs' ? { engine: patch.engine } : {}),
    ...(VALID_VOICE_EFFECTS.has(patch.effect) ? { effect: patch.effect } : {}),
    ...(patch.speed !== undefined ? { speed: clampTtsSpeed(patch.speed, current.speed) } : {})
  };

  if (db) {
    db.prepare(`
      INSERT INTO memory (key, data, updated_at)
      VALUES ('tts_config', ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET
        data = excluded.data,
        updated_at = datetime('now')
    `).run(JSON.stringify(next));
  }
  return next;
}

export function computeCompensatedElevenSpeed(effect = 'normal', desiredSpeed = 0.9) {
  const pitchFactor = EFFECT_PITCH_RATE[effect] || 1.0;
  const target = clampTtsSpeed(desiredSpeed, 0.9);
  // ElevenLabs accepte voice_settings.speed dans [0.70 .. 1.20]
  return Math.round(Math.max(0.7, Math.min(1.15, target / pitchFactor)) * 100) / 100;
}

function getVoiceSettingsForEmotion(emotion = 'idle', { effect = 'normal', speed = 0.9, lowBattery = false, strict = false } = {}) {
  if (strict || emotion === 'serious') {
    // Voix Mode Rouge (Boss / Coach de défi) : voix masculine théâtrale 100% naturelle (zéro artefact robotique !)
    return {
      stability: 0.5,
      similarity_boost: 0.8,
      style: 0.22,
      speed: 0.98,
      use_speaker_boost: true
    };
  }
  const compensatedSpeed = computeCompensatedElevenSpeed(effect, speed);
  if (lowBattery) {
    // Garde la voix et la vitesse normales (pas lourde), juste un ton légèrement plus doux/posé
    return {
      stability: 0.56,
      similarity_boost: 0.78,
      style: 0.16,
      speed: compensatedSpeed,
      use_speaker_boost: true
    };
  }
  switch (emotion) {
    case 'happy':
    case 'surprised':
      return { stability: 0.45, similarity_boost: 0.78, style: 0.3, speed: compensatedSpeed, use_speaker_boost: true };
    case 'thinking':
      return { stability: 0.58, similarity_boost: 0.75, style: 0.1, speed: compensatedSpeed, use_speaker_boost: true };
    default:
      return { stability: 0.54, similarity_boost: 0.78, style: 0.18, speed: compensatedSpeed, use_speaker_boost: true };
  }
}

export function createElevenLabsProvider(config = {}) {
  const apiKey = config.apiKey ?? process.env.ELEVENLABS_API_KEY ?? '';
  const modelId = config.modelId || process.env.ELEVENLABS_MODEL || DEFAULT_ELEVEN_MODEL;
  const timeoutMs = config.timeoutMs || 15000;

  const isPlaceholder =
    !apiKey ||
    apiKey.includes('votre_cle_api') ||
    apiKey.includes('REMPLACER');

  const isConfigured = !isPlaceholder;
  let cachedVoices = null;
  let cachedAt = 0;

  return {
    name: 'elevenlabs',
    modelId,
    isConfigured,

    /**
     * Liste uniquement des voix natives FRANÇAISES :
     * 1. Voix françaises présentes sur votre compte (/v1/voices filtrées FR)
     * 2. Bibliothèque officielle ElevenLabs filtrée en français (/v1/shared-voices?language=fr)
     */
    async listVoices({ forceRefresh = false } = {}) {
      if (!isConfigured) {
        return [];
      }
      if (!forceRefresh && cachedVoices && Date.now() - cachedAt < VOICES_CACHE_TTL_MS) {
        return cachedVoices;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = { 'xi-api-key': apiKey, Accept: 'application/json' };
        const [myRes, charRes, sharedRes] = await Promise.all([
          fetch('https://api.elevenlabs.io/v1/voices', { method: 'GET', headers, signal: controller.signal }),
          fetch('https://api.elevenlabs.io/v1/shared-voices?language=fr&use_cases=characters_animation&page_size=20', {
            method: 'GET',
            headers,
            signal: controller.signal
          }),
          fetch('https://api.elevenlabs.io/v1/shared-voices?language=fr&age=young&page_size=20', {
            method: 'GET',
            headers,
            signal: controller.signal
          })
        ]);

        const myData = await myRes.json().catch(() => ({}));
        const charData = await charRes.json().catch(() => ({}));
        const sharedData = await sharedRes.json().catch(() => ({}));

        if (!myRes.ok && !charRes.ok && !sharedRes.ok) {
          const msg = myData?.detail?.message || charData?.detail?.message || `Erreur ElevenLabs (HTTP ${myRes.status})`;
          const err = new Error(msg);
          err.status = myRes.status;
          throw err;
        }

        const seen = new Set();
        const voices = [];

        // 1. Sélection curatée de voix françaises Personnages / Mascottes / Jeunes (en tête de liste !)
        for (const v of CURATED_FR_CHARACTER_VOICES) {
          seen.add(v.voice_id);
          voices.push({ ...v });
        }

        // 2. Voix françaises personnelles du compte (ex: voix clonées ou ajoutées)
        if (myRes.ok && Array.isArray(myData?.voices)) {
          for (const v of myData.voices) {
            if (!isNativeFrenchAccountVoice(v) || seen.has(v.voice_id)) continue;
            seen.add(v.voice_id);
            voices.push({
              voice_id: v.voice_id,
              name: v.name,
              group: 'personal',
              category: v.category || 'personal',
              accent: v.labels?.accent || 'français',
              gender: v.labels?.gender || '',
              age: v.labels?.age || '',
              description: v.labels?.description || v.description || ''
            });
          }
        }

        // 3. Autres voix françaises jeunes & personnages issues de la bibliothèque ElevenLabs
        const extraLibrary = [
          ...(charRes.ok && Array.isArray(charData?.voices) ? charData.voices : []),
          ...(sharedRes.ok && Array.isArray(sharedData?.voices) ? sharedData.voices : [])
        ].filter((v) => v.free_users_allowed !== false && !ENGLISH_ACCENTS.has(String(v.accent || '').toLowerCase()));

        for (const v of extraLibrary) {
          if (!v.voice_id || seen.has(v.voice_id)) continue;
          seen.add(v.voice_id);
          const isChar = v.use_case === 'characters_animation' || v.age === 'young';
          voices.push({
            voice_id: v.voice_id,
            name: v.name,
            group: isChar ? 'characters_fr' : 'library_fr',
            category: v.use_case || 'français',
            accent: v.accent || 'standard',
            gender: v.gender || '',
            age: v.age || '',
            description: v.description || ''
          });
        }

        cachedVoices = voices;
        cachedAt = Date.now();
        return voices;
      } finally {
        clearTimeout(timer);
      }
    },

    /**
     * Synthétise un texte court en audio MP3 basse latence via `eleven_flash_v2_5`.
     * Aucun fichier n'est écrit sur disque : retourne un Buffer en mémoire.
     */
    async synthesize({
      text,
      voiceId,
      emotion = 'idle',
      effect = 'normal',
      speed = 0.9,
      lowBattery = false,
      strict = false,
      language = 'fr'
    }) {
      if (!isConfigured) {
        const err = new Error('ELEVENLABS_API_KEY non configurée dans .env.');
        err.status = 503;
        throw err;
      }

      const cleanText = sanitizeAssistantOutput(text || '').trim().slice(0, 1400);
      if (!cleanText) {
        const err = new Error('Texte vide pour la synthèse vocale.');
        err.status = 400;
        throw err;
      }

      const isRedMode = Boolean(strict || emotion === 'serious');
      const requestedVoice = isRedMode
        ? (process.env.ELEVENLABS_RED_VOICE_ID || RED_MODE_VOICE_ID)
        : (voiceId || process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID);
      const safeVoiceId = String(requestedVoice).replace(/[^a-zA-Z0-9_-]/g, '');
      if (!safeVoiceId) {
        const err = new Error('Identifiant de voix ElevenLabs invalide.');
        err.status = 400;
        throw err;
      }

      const safeLang = ['fr', 'en', 'ar', 'es', 'de', 'it'].includes(String(language || 'fr').toLowerCase())
        ? String(language).toLowerCase()
        : 'fr';

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const url =
          `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(safeVoiceId)}/stream` +
          '?optimize_streaming_latency=1&output_format=mp3_44100_128';

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'xi-api-key': apiKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg'
          },
          body: JSON.stringify({
            text: cleanText,
            model_id: modelId,
            language_code: safeLang,
            voice_settings: getVoiceSettingsForEmotion(emotion, {
              effect,
              speed,
              lowBattery: Boolean(lowBattery),
              strict: isRedMode
            })
          }),
          signal: controller.signal
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const msg =
            errData?.detail?.message ||
            (typeof errData?.detail === 'string' ? errData.detail : '') ||
            `Erreur ElevenLabs TTS (HTTP ${res.status})`;
          const err = new Error(msg);
          err.status = res.status >= 400 && res.status < 600 ? res.status : 502;
          throw err;
        }

        const arrayBuffer = await res.arrayBuffer();
        return {
          buffer: Buffer.from(arrayBuffer),
          contentType: res.headers.get('content-type') || 'audio/mpeg',
          voiceId: safeVoiceId,
          modelId
        };
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

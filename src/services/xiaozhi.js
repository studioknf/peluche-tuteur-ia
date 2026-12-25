import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EFFECT_PITCH_RATE } from './tts.js';

/**
 * ============================================================================
 * PASSERELLE MATÉRIELLE XIAOZHI-ESP32 (Waveshare ESP32-S3-Touch-LCD-1.85)
 * ============================================================================
 * - 100 % en RAM : aucun fichier audio brut jamais écrit sur disque
 * - Zéro dépendance npm supplémentaire (Ogg/Opus mux/demux pur JS + ffmpeg pipe)
 * - Compatible protocole officiel Xiaozhi v1 / v2 / v3 (hello, listen, stt, llm, tts, abort, mcp)
 * - Endpoint OTA (/xiaozhi/ota) renvoyant wss://<host>/ws-xiaozhi + token
 */

// ----------------------------------------------------------------------------
// 1. CRC32 OGG (RFC 3533 — polynôme direct 0x04c11db7, sans réflexion)
// ----------------------------------------------------------------------------
const OGG_CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let r = i << 24;
  for (let j = 0; j < 8; j++) {
    r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
  }
  OGG_CRC_TABLE[i] = r >>> 0;
}

function oggCrc32(buf) {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function buildOggPage({ headerType = 0, granulePos = 0n, serial = 1, sequence = 0, packets = [] }) {
  const laceValues = [];
  let payloadSize = 0;
  for (const pkt of packets) {
    let rem = pkt.length;
    while (rem >= 255) {
      laceValues.push(255);
      rem -= 255;
    }
    laceValues.push(rem);
    payloadSize += pkt.length;
  }

  const headerSize = 27 + laceValues.length;
  const page = Buffer.alloc(headerSize + payloadSize);
  page.write('OggS', 0, 4, 'ascii');
  page[4] = 0; // version
  page[5] = headerType;
  page.writeBigInt64LE(BigInt(granulePos), 6);
  page.writeUInt32LE(serial >>> 0, 14);
  page.writeUInt32LE(sequence >>> 0, 18);
  page.writeUInt32LE(0, 22); // CRC placeholder
  page[26] = laceValues.length;
  for (let i = 0; i < laceValues.length; i++) {
    page[27 + i] = laceValues[i];
  }

  let offset = headerSize;
  for (const pkt of packets) {
    pkt.copy(page, offset);
    offset += pkt.length;
  }

  const crc = oggCrc32(page);
  page.writeUInt32LE(crc, 22);
  return page;
}

/**
 * Encapsule un tableau de paquets Opus bruts (ex. 16 kHz / 60 ms) en un flux Ogg/Opus RFC 7845 valide en RAM.
 */
export function packOpusFramesToOgg(frames = [], { sampleRate = 16000, channels = 1, frameDurationMs = 60 } = {}) {
  const validFrames = frames.filter((f) => Buffer.isBuffer(f) && f.length > 0);
  if (validFrames.length === 0) return Buffer.alloc(0);

  const serial = 0x54555445; // 'TUTE'
  const pages = [];
  let seq = 0;

  // Page 0 : OpusHead (19 octets, BOS flag = 0x02)
  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead', 0, 8, 'ascii');
  opusHead[8] = 1; // version
  opusHead[9] = channels;
  opusHead.writeUInt16LE(312, 10); // pre-skip standard (6.5ms @ 48kHz)
  opusHead.writeUInt32LE(sampleRate >>> 0, 12);
  opusHead.writeInt16LE(0, 16); // output gain
  opusHead[18] = 0; // channel mapping family 0
  pages.push(buildOggPage({ headerType: 0x02, granulePos: 0n, serial, sequence: seq++, packets: [opusHead] }));

  // Page 1 : OpusTags
  const vendor = Buffer.from('peluche-tuteur-ia', 'utf8');
  const opusTags = Buffer.alloc(8 + 4 + vendor.length + 4);
  opusTags.write('OpusTags', 0, 8, 'ascii');
  opusTags.writeUInt32LE(vendor.length, 8);
  vendor.copy(opusTags, 12);
  opusTags.writeUInt32LE(0, 12 + vendor.length);
  pages.push(buildOggPage({ headerType: 0x00, granulePos: 0n, serial, sequence: seq++, packets: [opusTags] }));

  // Pages suivantes : 1 paquet Opus par page (granule en unités 48 kHz selon RFC 7845)
  const samplesPerFrame48k = BigInt(Math.round((48000 * frameDurationMs) / 1000));
  let granule = 312n;

  for (let i = 0; i < validFrames.length; i++) {
    granule += samplesPerFrame48k;
    const isLast = i === validFrames.length - 1;
    pages.push(
      buildOggPage({
        headerType: isLast ? 0x04 : 0x00, // EOS sur la dernière page
        granulePos: granule,
        serial,
        sequence: seq++,
        packets: [validFrames[i]]
      })
    );
  }

  return Buffer.concat(pages);
}

/**
 * Extrait les paquets Opus bruts (sans OpusHead ni OpusTags) depuis un buffer Ogg/Opus en RAM.
 */
export function extractOpusPacketsFromOgg(oggBuffer) {
  if (!Buffer.isBuffer(oggBuffer) || oggBuffer.length < 27) return [];
  const packets = [];
  let pendingChunks = [];
  let offset = 0;

  while (offset + 27 <= oggBuffer.length) {
    if (
      oggBuffer[offset] !== 0x4f || // O
      oggBuffer[offset + 1] !== 0x67 || // g
      oggBuffer[offset + 2] !== 0x67 || // g
      oggBuffer[offset + 3] !== 0x53 // S
    ) {
      offset += 1;
      continue;
    }

    const numSegments = oggBuffer[offset + 26];
    const tableEnd = offset + 27 + numSegments;
    if (tableEnd > oggBuffer.length) break;

    let bodyOffset = tableEnd;
    for (let s = 0; s < numSegments; s++) {
      const segLen = oggBuffer[offset + 27 + s];
      if (bodyOffset + segLen > oggBuffer.length) {
        bodyOffset = oggBuffer.length;
        break;
      }
      if (segLen > 0) {
        pendingChunks.push(oggBuffer.subarray(bodyOffset, bodyOffset + segLen));
      }
      bodyOffset += segLen;

      if (segLen < 255) {
        const pkt = pendingChunks.length === 1 ? Buffer.from(pendingChunks[0]) : Buffer.concat(pendingChunks);
        pendingChunks = [];
        if (pkt.length > 0) {
          const isHeader =
            (pkt.length >= 8 && pkt.subarray(0, 8).toString('ascii') === 'OpusHead') ||
            (pkt.length >= 8 && pkt.subarray(0, 8).toString('ascii') === 'OpusTags');
          if (!isHeader) {
            packets.push(pkt);
          }
        }
      }
    }

    offset = bodyOffset;
  }

  return packets;
}

// ----------------------------------------------------------------------------
// 2. ENCAPSULATION BINAIRE XIAOZHI (v1 raw, v2 16-byte header, v3 4-byte header)
// ----------------------------------------------------------------------------
export function unwrapXiaozhiBinary(buffer, protocolVersion = 1) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (protocolVersion === 2 && buf.length >= 16) {
    const type = buf.readUInt16BE(2);
    const payloadSize = buf.readUInt32BE(12);
    const payload = buf.subarray(16, Math.min(buf.length, 16 + payloadSize));
    return { type, payload: Buffer.from(payload) };
  }
  if (protocolVersion === 3 && buf.length >= 4) {
    const type = buf[0];
    const payloadSize = buf.readUInt16BE(2);
    const payload = buf.subarray(4, Math.min(buf.length, 4 + payloadSize));
    return { type, payload: Buffer.from(payload) };
  }
  // v1 (par défaut) : trame Opus brute
  return { type: 0, payload: buf };
}

export function wrapXiaozhiBinary(opusFrame, protocolVersion = 1, timestampMs = 0) {
  const payload = Buffer.isBuffer(opusFrame) ? opusFrame : Buffer.from(opusFrame);
  if (protocolVersion === 2) {
    const out = Buffer.alloc(16 + payload.length);
    out.writeUInt16BE(2, 0);
    out.writeUInt16BE(0, 2); // 0 = OPUS
    out.writeUInt32BE(0, 4);
    out.writeUInt32BE(timestampMs >>> 0, 8);
    out.writeUInt32BE(payload.length >>> 0, 12);
    payload.copy(out, 16);
    return out;
  }
  if (protocolVersion === 3) {
    const out = Buffer.alloc(4 + payload.length);
    out[0] = 0; // 0 = OPUS
    out[1] = 0;
    out.writeUInt16BE(payload.length & 0xffff, 2);
    payload.copy(out, 4);
    return out;
  }
  return payload;
}

// ----------------------------------------------------------------------------
// 3. CONVERSION MP3 ELEVENLABS -> TRAMES OPUS 60ms EN RAM (ffmpeg pipe)
// ----------------------------------------------------------------------------
export function convertAudioBufferToOpusFrames(
  audioBuffer,
  { sampleRate = 24000, frameDurationMs = 60, bitrate = '24k', pitchRate = 1.0, timeoutMs = 15000 } = {}
) {
  return new Promise((resolve, reject) => {
    if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
      resolve([]);
      return;
    }

    const safePitch = Number.isFinite(Number(pitchRate))
      ? Math.max(0.7, Math.min(1.5, Number(pitchRate)))
      : 1.0;
    const usePitchShift = Math.abs(safePitch - 1.0) >= 0.01;
    const shiftedRate = Math.round(48000 * safePitch);

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      ...(usePitchShift ? ['-af', `aresample=48000,asetrate=${shiftedRate},aresample=${sampleRate}`] : []),
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-c:a',
      'libopus',
      '-frame_duration',
      String(frameDurationMs),
      '-b:a',
      bitrate,
      '-vbr',
      'off',
      '-application',
      'voip',
      '-f',
      'ogg',
      'pipe:1'
    ];

    const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error('Timeout conversion ffmpeg -> Opus.'));
      }
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    proc.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`ffmpeg indisponible pour la conversion Opus : ${err.message}`));
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const msg = Buffer.concat(stderrChunks).toString('utf8').trim();
        reject(new Error(`Erreur ffmpeg (code ${code}): ${msg || 'échec encodage Opus'}`));
        return;
      }
      const oggBuf = Buffer.concat(stdoutChunks);
      resolve(extractOpusPacketsFromOgg(oggBuf));
    });

    proc.stdin.on('error', () => {
      // ignore EPIPE si ffmpeg ferme tôt
    });
    proc.stdin.end(audioBuffer);
  });
}

/**
 * Mesure l'énergie RMS (0..32767) d'un court lot de trames Opus en RAM via ffmpeg -> s16le.
 * Permet une détection fiable voix vs silence même quand l'encodeur Opus ESP32 désactive le DTX.
 */
export function measureOpusChunkRms(opusFrames, { sampleRate = 16000, frameDurationMs = 60, timeoutMs = 2500 } = {}) {
  if (!Array.isArray(opusFrames) || opusFrames.length === 0) return Promise.resolve(0);
  const oggBuf = packOpusFramesToOgg(opusFrames, { sampleRate, channels: 1, frameDurationMs });
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 's16le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1'];
    const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);

    proc.stdout.on('data', (c) => chunks.push(c));
    proc.on('error', () => finish(null));
    proc.on('close', (code) => {
      if (code !== 0) return finish(null);
      const pcm = Buffer.concat(chunks);
      const samples = Math.floor(pcm.length / 2);
      if (samples === 0) return finish(0);
      let sumSq = 0;
      for (let i = 0; i < samples; i++) {
        const s = pcm.readInt16LE(i * 2);
        sumSq += s * s;
      }
      finish(Math.sqrt(sumSq / samples));
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(oggBuf);
  });
}

// ----------------------------------------------------------------------------
// 4. MAPPING ÉMOTIONS & RÉPONSE OTA XIAOZHI
// ----------------------------------------------------------------------------
const XIAOZHI_EMOTION_MAP = {
  idle: { emotion: 'neutral', emoji: '🙂' },
  happy: { emotion: 'happy', emoji: '😄' },
  thinking: { emotion: 'thinking', emoji: '🤔' },
  listening: { emotion: 'neutral', emoji: '👂' },
  surprised: { emotion: 'surprised', emoji: '😮' },
  serious: { emotion: 'angry', emoji: '😠' }
};

export function mapTutorEmotionToXiaozhi(emotion = 'idle') {
  return XIAOZHI_EMOTION_MAP[emotion] || XIAOZHI_EMOTION_MAP.idle;
}

export function buildXiaozhiOtaResponse({
  req,
  deviceToken,
  firmwareVersion = '2.6.0',
  firmwareUrl = '',
  force = 0
} = {}) {
  const forwardedProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  const isSecure = forwardedProto === 'https' || req?.socket?.encrypted === true;
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || 'localhost:3000')
    .split(',')[0]
    .trim();
  const wsProto = isSecure ? 'wss' : 'ws';
  const httpProto = isSecure ? 'https' : 'http';

  const resolvedFirmwareUrl =
    firmwareUrl === 'AUTO'
      ? `${httpProto}://${host}/xiaozhi/ota/firmware.bin?token=${encodeURIComponent(deviceToken || '')}`
      : String(firmwareUrl || '');

  return {
    server_time: {
      timestamp: Date.now(),
      timezone_offset: -new Date().getTimezoneOffset()
    },
    firmware: {
      version: firmwareVersion,
      url: resolvedFirmwareUrl,
      ...(force ? { force: 1 } : {})
    },
    websocket: {
      url: `${wsProto}://${host}/ws-xiaozhi`,
      token: deviceToken || ''
    }
  };
}

// ----------------------------------------------------------------------------
// 5. PHRASES CODES & ANTI-HALLUCINATION STT (VEILLE SILENCIEUSE PAR DÉFAUT)
// ----------------------------------------------------------------------------
function normalizeVoiceCommand(text = '') {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isPhantomSttNoise(text = '', knownNames = [], activeName = '') {
  const raw = String(text || '').trim();
  // Hallucinations de timestamps Gemini Audio ("00:01", "0:00 - 0:02", "[00:03]")
  if (/^\[?\d{1,2}:\d{2}(\s*[-–—]\s*\d{1,2}:\d{2})?\]?$/.test(raw)) return true;

  const norm = normalizeVoiceCommand(raw);
  if (!norm || norm.length < 2) return true;
  if (/^(silence|bruit|rien|aucun|merci|sous titrage|sous titres|music|musique|applaudissements|hm+|uh+|euh+|ah+|oh+)$/.test(norm)) {
    return true;
  }

  const words = norm.split(' ').filter(Boolean);
  const normKnown = (Array.isArray(knownNames) ? knownNames : [])
    .map((n) => normalizeVoiceCommand(n))
    .filter((n) => n && n.length >= 2);
  const normActive = normalizeVoiceCommand(activeName);

  // 1) Prénom isolé seul ("Wissem", "Jessim", "Milhan") -> quasi toujours une hallucination STT ou un frère qui appelle au loin
  if (words.length === 1 && normKnown.includes(words[0])) {
    return true;
  }

  // 2) Interpellation courte adressée à un AUTRE membre de la fratrie en arrière-plan (ex: "Continue Jessim", "Viens Milhan")
  //    sans intention explicite de changer de profil ("je m'appelle", "c'est", "passe à", "profil")
  if (words.length <= 3 && normActive) {
    const otherFamilyNames = normKnown.filter((n) => n !== normActive);
    const mentionsOtherSibling = otherFamilyNames.some((n) => words.includes(n));
    const isIntentionalSwitch = /\b(m appelle|appelle|c est|je suis|passe|change|profil|bonjour|salut|coucou)\b/.test(norm);
    if (mentionsOtherSibling && !isIntentionalSwitch) {
      return true;
    }
  }

  return false;
}

export function matchesWakeDiscussionPhrase(text = '', companionName = '') {
  const norm = normalizeVoiceCommand(text);
  if (!norm) return false;
  // 1) "C'est parti mon ami" / "C'est parti les amis" / "C'est parti [Nom]"
  if (/\bc\s*est\s+parti\s+(mon\s+ami|mon\s+pote|les\s+amis|l\s+ami|la\s+peluche)\b/.test(norm)) return true;
  if (/\b(demarre|lance|active|ouvre)\s+(la\s+|le\s+)?discussion\b/.test(norm)) return true;
  // 2) "Bonjour [Nom]" / "Salut [Nom]" / "Coucou [Nom]" / "Hey [Nom]" / "Dis [Nom]" / "C'est parti [Nom]"
  const cleanName = normalizeVoiceCommand(companionName);
  if (cleanName && cleanName.length >= 2) {
    const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\bc\\s*est\\s+parti\\s+${escaped}\\b`).test(norm)) return true;
    if (new RegExp(`\\b(bonjour|salut|coucou|bonsoir|hey|he|dis|allo|hello|ok)\\s+${escaped}\\b`).test(norm)) {
      return true;
    }
    if (new RegExp(`^${escaped}\\s+(bonjour|salut|coucou|c\\s*est\\s+parti|reveille|ecoute)`).test(norm)) {
      return true;
    }
  }
  return false;
}

export function matchesStopDiscussionPhrase(text = '') {
  const norm = normalizeVoiceCommand(text);
  if (!norm) return false;
  if (/\b(stop|arrete|arret|coupe|fin|termine|ferme)\b.{0,18}\b(discussion|conversation|micro|ecoute)\b/.test(norm)) {
    return true;
  }
  if (/^(stop|arrete)\s+(la|le)\s+discussion$/.test(norm)) return true;
  return false;
}

// ----------------------------------------------------------------------------
// 6. GESTIONNAIRE DE SESSION WEBSOCKET XIAOZHI-ESP32 (/ws-xiaozhi)
// ----------------------------------------------------------------------------
const MAX_UTTERANCE_FRAMES = 320; // ~19s max @ 60ms/frame (anti-fuite RAM)
const WAKE_MAX_FRAMES = 65; // ~3,9s max pour une phrase code ("Bonjour [Nom]" / "C'est parti mon ami") -> zéro attente 20s !
const PRE_SPEECH_RING_FRAMES = 8; // ~480ms de pré-buffer avant la voix en veille passive -> audio ultra-court & Gemini STT < 400ms !
const MIN_UTTERANCE_FRAMES = 5; // ~300ms min pour éviter les faux déclenchements
const VAD_CHUNK_FRAMES = 5; // ~300ms par fenêtre d'analyse RMS (mode discussion)
const WAKE_VAD_CHUNK_FRAMES = 3; // ~180ms par fenêtre en veille passive -> détection quasi instantanée !
const DEFAULT_SILENCE_AUTO_SEND_MS = 2200; // envoi auto après 2,2 s de silence réel après parole
const WAKE_SILENCE_AUTO_SEND_MS = 650; // 0,65 s de silence suffit pour valider une phrase code !
const NO_SPEECH_TIMEOUT_MS = 6500; // retour calme en idle si l'enfant a tapé sans parler
const SPEECH_RMS_MIN = 780; // seuil RMS proximité : capte l'enfant qui parle à la peluche, ignore les voix lointaines de la pièce !
const SPEECH_RMS_CLOSE_PEAK = 1250; // pic fort permettant les réponses ultra-courtes d'un mot ("oui", "PIB") de près

export function attachXiaozhiConnection({
  ws,
  req,
  provider,
  ttsProvider,
  getTtsConfig,
  getKnownProfileNames,
  getSyncState,
  onUserTranscript,
  onEmotionChange,
  onPelucheAction,
  audioConverter = convertAudioBufferToOpusFrames,
  voiceEnergyMeter = measureOpusChunkRms,
  silenceAutoSendMs = DEFAULT_SILENCE_AUTO_SEND_MS,
  initialDiscussionActive = false
}) {
  const sessionId = crypto.randomBytes(8).toString('hex');
  const deviceId = String(req?.headers?.['device-id'] || 'esp32-waveshare');
  const headerProto = Number.parseInt(String(req?.headers?.['protocol-version'] || '1'), 10);

  const state = {
    sessionId,
    deviceId,
    protocolVersion: [1, 2, 3].includes(headerProto) ? headerProto : 1,
    clientSampleRate: 16000,
    serverSampleRate: 24000,
    frameDurationMs: 60,
    discussionActive: Boolean(initialDiscussionActive),
    wakeListenUntil: 0,
    lastStopDiscussionAt: 0,
    listening: false,
    listenMode: 'auto',
    listenStartedAt: 0,
    audioFrames: [],
    vadPendingFrames: [],
    vadRunning: false,
    noiseFloor: 180,
    noiseSamples: 0,
    consecutiveSpeechChunks: 0,
    hasVoiceEnergy: false,
    lastVoiceFrameAt: 0,
    lastCountdownSyncAt: 0,
    countdownActive: false,
    silenceTimer: null,
    processing: false,
    speaking: false,
    abortTts: false,
    ttsStopSent: false,
    ttsSleepCancel: null
  };

  function sendJson(obj) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ session_id: state.sessionId, ...obj }));
    }
  }

  function sendPelucheSync(override = {}) {
    if (ws.readyState !== 1) return;
    const includeCourses = Boolean(override.includeCourses);
    const base = typeof getSyncState === 'function' ? getSyncState({ includeCourses, req }) : {};
    const payload = {
      peluche_sync: true,
      emotion: override.emotion ?? base.emotion ?? 'idle',
      mode: override.mode ?? base.mode ?? 'libre',
      discussion_active: override.discussion_active !== undefined ? Boolean(override.discussion_active) : state.discussionActive,
      companion_name: String(override.companion_name ?? base.companion_name ?? 'Peluche'),
      volume: Number(override.volume ?? base.volume ?? 55),
      brightness: Number(override.brightness ?? base.brightness ?? 80),
      auto_brightness: Boolean(override.auto_brightness ?? base.auto_brightness ?? true),
      touch_sensitivity: Number(override.touch_sensitivity ?? base.touch_sensitivity ?? 2),
      language: String(override.language ?? base.language ?? 'fr'),
      auto_sleep_min: Number(override.auto_sleep_min ?? base.auto_sleep_min ?? 5),
      accessory: override.accessory ?? base.accessory ?? 'none',
      xp: Number(override.xp ?? base.xp ?? 0),
      level: Number(override.level ?? base.level ?? 1),
      streak: Number(override.streak ?? base.streak ?? 0),
      battery: Number(override.battery ?? base.battery ?? 85),
      epoch_s: Number(override.epoch_s ?? base.epoch_s ?? Math.floor(Date.now() / 1000)),
      tz_offset_min: Number(override.tz_offset_min ?? base.tz_offset_min ?? 60),
      strict: Boolean(override.strict ?? base.strict ?? false)
    };
    const otaVer = override.ota_version ?? base.ota_version;
    const otaUrl = override.ota_url ?? base.ota_url;
    if (otaVer) payload.ota_version = String(otaVer);
    if (otaUrl) payload.ota_url = String(otaUrl);
    const courses = override.courses ?? base.courses;
    if (Array.isArray(courses)) {
      payload.courses = courses;
    }
    if (override.listen_countdown_ms !== undefined) {
      payload.listen_countdown_ms = Math.max(0, Math.round(Number(override.listen_countdown_ms) || 0));
    }
    sendJson({ type: 'custom', payload });
  }

  function clearSilenceTimer() {
    if (state.silenceTimer) {
      clearTimeout(state.silenceTimer);
      state.silenceTimer = null;
    }
  }

  function resetListeningCapture() {
    clearSilenceTimer();
    state.audioFrames = [];
    state.vadPendingFrames = [];
    state.consecutiveSpeechChunks = 0;
    state.hasVoiceEnergy = false;
    state.noiseFloor = 180;
    state.noiseSamples = 0;
    state.lastVoiceFrameAt = 0;
    state.lastCountdownSyncAt = 0;
    state.countdownActive = false;
  }

  function abortCurrentTts() {
    state.abortTts = true;
    if (typeof state.ttsSleepCancel === 'function') {
      const fn = state.ttsSleepCancel;
      state.ttsSleepCancel = null;
      fn();
    }
    if (state.speaking && !state.ttsStopSent) {
      state.ttsStopSent = true;
      sendJson({ type: 'tts', state: 'stop' });
    }
  }

  async function streamOpusReply(
    replyText,
    emotion = 'idle',
    { strict = false, lowBattery = false, language = 'fr', speedOverride = null } = {}
  ) {
    const cleanText = String(replyText || '').trim();
    if (!cleanText || ws.readyState !== 1) return;

    const mapped = mapTutorEmotionToXiaozhi(emotion);
    sendPelucheSync({ emotion, strict, listen_countdown_ms: 0 });
    sendJson({ type: 'llm', emotion: mapped.emotion, text: mapped.emoji });
    sendJson({ type: 'tts', state: 'start' });
    sendJson({ type: 'tts', state: 'sentence_start', text: cleanText });

    state.speaking = true;
    state.abortTts = false;
    state.ttsStopSent = false;

    try {
      if (ttsProvider?.isConfigured) {
        const ttsCfg = typeof getTtsConfig === 'function' ? getTtsConfig() : {};
        const activeEffect = strict ? 'normal' : (ttsCfg.effect || 'peluche');
        const configuredSpeed = Number.isFinite(Number(ttsCfg.speed)) && Number(ttsCfg.speed) > 0 ? Number(ttsCfg.speed) : 0.9;
        const activeSpeed =
          speedOverride !== null && speedOverride !== undefined && Number.isFinite(Number(speedOverride)) && Number(speedOverride) > 0
            ? Number(speedOverride)
            : configuredSpeed;
        const pitchRate = strict ? 1.0 : (EFFECT_PITCH_RATE[activeEffect] || 1.0);

        const synth = await ttsProvider.synthesize({
          text: cleanText,
          voiceId: ttsCfg.voiceId,
          emotion,
          effect: activeEffect,
          speed: activeSpeed,
          lowBattery,
          strict,
          language
        });

        if (state.abortTts || ws.readyState !== 1) return;

        const opusFrames = await audioConverter(synth.buffer, {
          sampleRate: state.serverSampleRate,
          frameDurationMs: state.frameDurationMs,
          pitchRate
        });

        const pacingMs = Math.max(20, state.frameDurationMs - 6);
        const startTs = Date.now();

        for (let i = 0; i < opusFrames.length; i++) {
          if (state.abortTts || ws.readyState !== 1) break;
          const packet = wrapXiaozhiBinary(opusFrames[i], state.protocolVersion, i * state.frameDurationMs);
          ws.send(packet, { binary: true });

          // Pré-buffer de 3 frames puis cadencement fluide pour ne pas saturer la file audio de l'ESP32
          if (i >= 3) {
            const targetElapsed = (i - 2) * pacingMs;
            const waitMs = targetElapsed - (Date.now() - startTs);
            if (waitMs > 4) {
              await new Promise((r) => {
                const t = setTimeout(() => {
                  state.ttsSleepCancel = null;
                  r();
                }, waitMs);
                state.ttsSleepCancel = () => {
                  clearTimeout(t);
                  r();
                };
              });
            }
          }
        }
      }
    } catch (err) {
      console.error(`[Xiaozhi ${deviceId}] Erreur synthèse/encodage TTS Opus:`, err.message);
    } finally {
      state.speaking = false;
      state.ttsSleepCancel = null;
      if (!state.ttsStopSent) {
        state.ttsStopSent = true;
        sendJson({ type: 'tts', state: 'stop' });
      }
    }
  }

  async function finalizeUtterance() {
    clearSilenceTimer();
    if (!state.listening && state.audioFrames.length === 0) return;

    const frames = state.audioFrames;
    state.listening = false;
    resetListeningCapture();

    if (state.processing || frames.length < MIN_UTTERANCE_FRAMES) {
      if (!state.processing && state.discussionActive) {
        onEmotionChange?.('idle');
        sendPelucheSync({ emotion: 'idle', listen_countdown_ms: 0 });
      }
      return;
    }

    state.processing = true;
    // En discussion active : passage immédiat en mode Réflexion (yeux violets + 3 orbes).
    // En veille vocale passive (!discussionActive) : AUCUN flash violet/cyan sur l'écran tant que la phrase code n'est pas confirmée !
    if (state.discussionActive) {
      onEmotionChange?.('thinking');
      sendPelucheSync({ emotion: 'thinking', listen_countdown_ms: 0 });
      sendJson({ type: 'llm', emotion: 'thinking', text: '🤔' });
    }

    try {
      const oggBuffer = packOpusFramesToOgg(frames, {
        sampleRate: state.clientSampleRate,
        channels: 1,
        frameDurationMs: state.frameDurationMs
      });

      const syncBefore = typeof getSyncState === 'function' ? getSyncState({ includeCourses: false, req }) : {};
      const activeLanguage = String(syncBefore?.language || 'fr');
      const companionName = String(syncBefore?.companion_name || 'Peluche');
      const knownNames = typeof getKnownProfileNames === 'function' ? getKnownProfileNames() : [];
      const sttRes = await provider.transcribeAudio({
        buffer: oggBuffer,
        mimeType: 'audio/ogg',
        knownNames: [companionName, ...knownNames].filter(Boolean),
        language: state.discussionActive ? activeLanguage : 'fr'
      });

      const activeProfileName = String(syncBefore?.active_profile_name || '');
      const transcript = String(sttRes?.text || '').trim();
      if (!transcript || ws.readyState !== 1) {
        if (state.discussionActive) {
          onEmotionChange?.('idle');
          sendPelucheSync({ emotion: 'idle', listen_countdown_ms: 0 });
          sendJson({ type: 'llm', emotion: 'neutral', text: '🙂' });
        }
        return;
      }

      // 1. Veille silencieuse : vérifie la phrase code AVANT isPhantomSttNoise pour ne jamais rater "Bonjour Kibo" / "C'est parti mon ami" !
      if (!state.discussionActive) {
        if (matchesWakeDiscussionPhrase(transcript, companionName)) {
          state.discussionActive = true;
          state.wakeListenUntil = 0;
          sendJson({ type: 'stt', text: transcript });
          sendPelucheSync({ discussion_active: true, emotion: 'happy', listen_countdown_ms: 0 });
          onEmotionChange?.('happy');
          await streamOpusReply("C'est parti, je t'écoute !", 'happy');
          return;
        }
        // Sinon : 100 % MUET (zéro flash écran, zéro monologue, zéro token LLM !)
        state.wakeListenUntil = 0;
        return;
      }

      if (isPhantomSttNoise(transcript, knownNames, activeProfileName)) {
        onEmotionChange?.('idle');
        sendPelucheSync({ emotion: 'idle', listen_countdown_ms: 0 });
        sendJson({ type: 'llm', emotion: 'neutral', text: '🙂' });
        return;
      }

      // 2. Phrase code d'arrêt : "STOP la/le discussion" -> coupe immédiatement (0 token LLM !)
      if (matchesStopDiscussionPhrase(transcript)) {
        state.discussionActive = false;
        state.wakeListenUntil = 0;
        state.lastStopDiscussionAt = Date.now();
        sendJson({ type: 'stt', text: transcript });
        sendPelucheSync({ discussion_active: false, emotion: 'idle', listen_countdown_ms: 0 });
        onEmotionChange?.('idle');
        await streamOpusReply("D'accord, j'arrête la discussion. À tout à l'heure !", 'idle');
        state.lastStopDiscussionAt = Date.now();
        sendPelucheSync({ discussion_active: false, emotion: 'idle', listen_countdown_ms: 0 });
        return;
      }

      sendJson({ type: 'stt', text: transcript });

      const reply = await onUserTranscript(transcript, { deviceId: state.deviceId, sessionId: state.sessionId });
      if (reply?.text && ws.readyState === 1 && state.discussionActive) {
        await streamOpusReply(reply.text, reply.emotion || 'idle', {
          strict: Boolean(reply.strict || reply.emotion === 'serious'),
          lowBattery: Boolean(reply.lowBattery),
          language: reply.language || activeLanguage,
          speedOverride: reply.ttsSpeed ?? null
        });
      } else if (ws.readyState === 1) {
        onEmotionChange?.('idle');
        sendPelucheSync({ emotion: 'idle', listen_countdown_ms: 0 });
      }
    } catch (err) {
      console.error(`[Xiaozhi ${deviceId}] Erreur traitement vocal:`, err.message);
      onEmotionChange?.('idle');
      sendPelucheSync({ emotion: 'idle', listen_countdown_ms: 0 });
      sendJson({
        type: 'alert',
        status: 'Erreur',
        message: 'Oups, petit souci de connexion. Réessaie !',
        emotion: 'sad'
      });
    } finally {
      state.processing = false;
    }
  }

  async function evaluateVadChunk(chunk) {
    if (!state.listening || state.processing || state.speaking || state.listenMode === 'manual') return;
    state.vadRunning = true;
    try {
      const rms = await voiceEnergyMeter(chunk, {
        sampleRate: state.clientSampleRate,
        frameDurationMs: state.frameDurationMs
      });
      if (!state.listening || state.processing || state.speaking || rms === null || !Number.isFinite(rms)) return;

      const now = Date.now();
      const speechThreshold = Math.max(SPEECH_RMS_MIN, state.noiseFloor * 2.5);

      if (rms >= speechThreshold) {
        state.consecutiveSpeechChunks += 1;
        state.lastVoiceFrameAt = now;
        // En veille passive (fenêtres 180 ms), 1 fenêtre forte ou 2 fenêtres consécutives déclenchent tout de suite la capture phrase code !
        if (state.consecutiveSpeechChunks >= 2 || rms >= SPEECH_RMS_CLOSE_PEAK) {
          state.hasVoiceEnergy = true;
        }
        if (state.countdownActive) {
          state.countdownActive = false;
          if (state.discussionActive) {
            sendPelucheSync({ emotion: 'listening', listen_countdown_ms: 0 });
          }
        }
      } else {
        state.consecutiveSpeechChunks = 0;
        // Calibre en douceur le bruit ambiant de la pièce quand personne ne parle
        if (!state.hasVoiceEnergy && state.noiseSamples < 12) {
          state.noiseFloor = Math.min(480, Math.round(state.noiseFloor * 0.75 + rms * 0.25));
          state.noiseSamples += 1;
        }

        if (state.hasVoiceEnergy) {
          const silentMs = now - state.lastVoiceFrameAt;
          // En veille vocale passive (!discussionActive), 650 ms de silence suffisent -> activation quasi immédiate (~1 s) !
          const effectiveSilenceMs = state.discussionActive
            ? silenceAutoSendMs
            : Math.min(silenceAutoSendMs, WAKE_SILENCE_AUTO_SEND_MS);
          const remainingMs = Math.max(0, effectiveSilenceMs - silentMs);
          if (remainingMs <= 0) {
            await finalizeUtterance();
            return;
          }
          if (!state.countdownActive || now - state.lastCountdownSyncAt >= 650) {
            state.countdownActive = true;
            state.lastCountdownSyncAt = now;
            if (state.discussionActive || now < state.wakeListenUntil) {
              sendPelucheSync({ emotion: 'listening', listen_countdown_ms: remainingMs });
            }
          }
        } else if (now - state.listenStartedAt >= NO_SPEECH_TIMEOUT_MS) {
          // Aucune voix proche -> vide le buffer RAM sans appeler Gemini (0 token dépensé)
          resetListeningCapture();
          if (state.discussionActive) {
            state.listening = false;
            onEmotionChange?.('idle');
            sendPelucheSync({ emotion: 'idle', listen_countdown_ms: 0 });
          } else {
            state.listenStartedAt = now;
          }
        }
      }
    } catch {
      // ignore VAD glitch
    } finally {
      state.vadRunning = false;
    }
  }

  ws.on('message', async (data, isBinary) => {
    if (isBinary) {
      // CRITIQUE : ignore aussi les trames pendant state.processing ou juste après un STOP discussion !
      if (state.speaking || state.processing) return;
      const now = Date.now();
      if (!state.discussionActive && now < state.lastStopDiscussionAt + 4000) return;

      const { type, payload } = unwrapXiaozhiBinary(data, state.protocolVersion);
      if (type !== 0 || !payload.length) return;

      const showListeningUi = state.discussionActive || now < state.wakeListenUntil;
      if (!state.listening) {
        state.listening = true;
        state.listenStartedAt = now;
        resetListeningCapture();
        if (showListeningUi) {
          onEmotionChange?.('listening');
          sendPelucheSync({ emotion: 'listening', listen_countdown_ms: 0 });
        }
      }

      const activeMaxFrames = state.discussionActive ? MAX_UTTERANCE_FRAMES : WAKE_MAX_FRAMES;
      if (!state.discussionActive && !state.hasVoiceEnergy && state.listenMode !== 'manual') {
        // Ring-buffer pré-parole ultra-court (480 ms) en veille passive -> évite d'envoyer 10 s de silence à Gemini !
        state.audioFrames.push(payload);
        if (state.audioFrames.length > PRE_SPEECH_RING_FRAMES) {
          state.audioFrames.shift();
        }
      } else if (state.audioFrames.length < activeMaxFrames) {
        state.audioFrames.push(payload);
      }

      if (state.listenMode !== 'manual') {
        const chunkTrigger = state.discussionActive ? VAD_CHUNK_FRAMES : WAKE_VAD_CHUNK_FRAMES;
        state.vadPendingFrames.push(payload);
        if (state.vadPendingFrames.length >= chunkTrigger && !state.vadRunning) {
          const chunk = state.vadPendingFrames.splice(0, state.vadPendingFrames.length);
          evaluateVadChunk(chunk);
        }
      }

      if (state.hasVoiceEnergy && state.audioFrames.length >= activeMaxFrames) {
        await finalizeUtterance();
      } else if (state.discussionActive && state.audioFrames.length >= MAX_UTTERANCE_FRAMES) {
        await finalizeUtterance();
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }

    switch (msg.type) {
      case 'hello': {
        if ([1, 2, 3].includes(Number(msg.version))) {
          state.protocolVersion = Number(msg.version);
        }
        if (Number.isFinite(Number(msg.audio_params?.sample_rate))) {
          state.clientSampleRate = Number(msg.audio_params.sample_rate);
        }
        if (Number.isFinite(Number(msg.audio_params?.frame_duration))) {
          state.frameDurationMs = Number(msg.audio_params.frame_duration);
        }

        sendJson({
          type: 'hello',
          transport: 'websocket',
          version: state.protocolVersion,
          audio_params: {
            format: 'opus',
            sample_rate: state.serverSampleRate,
            channels: 1,
            frame_duration: state.frameDurationMs
          }
        });
        // Envoie immédiatement le skin HD, le mode, l'heure, les XP et les cours/fiches à l'écran Pixar de l'ESP32
        sendPelucheSync({ includeCourses: true });
        break;
      }

      case 'listen': {
        const listenState = String(msg.state || '').toLowerCase();
        state.listenMode = msg.mode ? String(msg.mode).toLowerCase() : 'auto';
        const now = Date.now();

        if (listenState === 'start') {
          abortCurrentTts();
          if (!state.discussionActive && now < state.lastStopDiscussionAt + 4000) {
            state.listening = false;
            resetListeningCapture();
            sendPelucheSync({ discussion_active: false, emotion: 'idle', listen_countdown_ms: 0 });
            break;
          }
          state.listening = true;
          state.listenStartedAt = now;
          resetListeningCapture();
          // N'affiche JAMAIS l'état "Listening" si la discussion est en veille silencieuse (sauf fenêtre phrase code explicite) !
          if (state.discussionActive || now < state.wakeListenUntil) {
            onEmotionChange?.('listening');
            sendPelucheSync({ emotion: 'listening', listen_countdown_ms: 0 });
          } else {
            sendPelucheSync({ discussion_active: false, emotion: 'idle', listen_countdown_ms: 0 });
          }
        } else if (listenState === 'stop') {
          await finalizeUtterance();
        } else if (listenState === 'detect') {
          // Ignore les faux réveils WakeNet chinois/anglais quand la discussion est en veille silencieuse !
          abortCurrentTts();
          state.listening = false;
          resetListeningCapture();
          if (state.discussionActive) {
            onEmotionChange?.('happy');
            sendPelucheSync({ emotion: 'happy', listen_countdown_ms: 0 });
            sendJson({ type: 'llm', emotion: 'happy', text: '😄' });
          } else {
            sendPelucheSync({ discussion_active: false, emotion: 'idle', listen_countdown_ms: 0 });
          }
        }
        break;
      }

      case 'abort': {
        abortCurrentTts();
        state.listening = false;
        resetListeningCapture();
        break;
      }

      case 'mcp': {
        // 1. Commandes tactiles du menu circulaire WatchOS de la Peluche (changement de mode / skin)
        let rpc = msg.payload;
        if (typeof rpc === 'string') {
          try {
            rpc = JSON.parse(rpc);
          } catch {
            rpc = null;
          }
        }
        if (rpc && rpc.peluche_action && typeof onPelucheAction === 'function') {
          try {
            const act = String(rpc.peluche_action);
            if (act === 'start_discussion' || act === 'set_mode' || act === 'start_node_mode' || act === 'start_defi') {
              state.discussionActive = true;
              state.wakeListenUntil = 0;
            } else if (act === 'wake_listen') {
              state.wakeListenUntil = Date.now() + 7500;
            } else if (act === 'stop_discussion') {
              state.discussionActive = false;
              state.wakeListenUntil = 0;
              state.lastStopDiscussionAt = Date.now();
              abortCurrentTts();
              state.listening = false;
              resetListeningCapture();
            }
            const updated = await onPelucheAction(rpc, { req });
            sendPelucheSync({ ...(updated || {}), discussion_active: state.discussionActive });
          } catch (err) {
            console.error(`[Xiaozhi ${deviceId}] Erreur peluche_action:`, err.message);
          }
          break;
        }
        // 2. Réponse JSON-RPC 2.0 minimale si l'ESP32 envoie une négociation MCP standard
        if (rpc && rpc.id !== undefined && rpc.method) {
          if (rpc.method === 'initialize') {
            sendJson({
              type: 'mcp',
              payload: {
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  protocolVersion: '2024-11-05',
                  capabilities: {},
                  serverInfo: { name: 'peluche-tuteur-ia', version: '1.0.0' }
                }
              }
            });
          } else if (rpc.method === 'tools/list') {
            sendJson({
              type: 'mcp',
              payload: { jsonrpc: '2.0', id: rpc.id, result: { tools: [] } }
            });
          }
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    abortCurrentTts();
    clearSilenceTimer();
    state.audioFrames = [];
  });

  return { state, streamOpusReply, sendPelucheSync, abortCurrentTts };
}

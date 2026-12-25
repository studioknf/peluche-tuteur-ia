import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { WebSocket, WebSocketServer } from 'ws';

import { initDb } from './db.js';
import { createAIProvider } from './providers/index.js';
import { MAX_FILE_SIZE_BYTES, parseUploadedCourseFile } from './services/files.js';
import {
  CORE_SELF_AWARENESS_TEXT,
  PARENT_TONE_PRESETS,
  clearParentPin,
  createExam,
  deleteExam,
  equipAccessory,
  getCompanionSettings,
  getParentPersonaConfig,
  getParentPinStatus,
  getProfileGamification,
  getSleepScheduleStatus,
  getUpcomingExams,
  listExams,
  normalizeHHMM,
  setParentPin,
  updateCompanionSettings,
  updateExamStatus,
  updateParentPersonaConfig,
  verifyParentPin
} from './services/essentials.js';
import { computeFocusPlan } from './services/focus.js';
import { createPerplexitySearchProvider } from './services/search.js';
import { createElevenLabsProvider, getSavedTtsConfig, saveTtsConfig } from './services/tts.js';
import { attachXiaozhiConnection, buildXiaozhiOtaResponse } from './services/xiaozhi.js';
import {
  appendChatHistory,
  consolidateProfileMemory,
  countUnreadAlerts,
  createProfile,
  deleteNode,
  deleteParentAlert,
  deleteProfile,
  getBossEligibleNodes,
  getContextSubgraph,
  getNextNodeToReview,
  getNodeById,
  getParentAnalytics,
  getProfileById,
  getRecentChatHistory,
  getUserMemory,
  getWeakNodes,
  ingestCourse,
  listChallengeHistory,
  listEdges,
  listNodes,
  listParentAlerts,
  listProfiles,
  reassignNodesProfile,
  recordActivityEvent,
  recordChallengeResult,
  recordParentAlert,
  resetUserMemory,
  resolveAllParentAlerts,
  updateParentAlertStatus,
  updateUserMemory,
  upsertEdge,
  upsertNode
} from './services/graph.js';
import { handleTutorTurn, normalizeMode, pickCrowdControlReply } from './services/tutor.js';
import { createUsageQuotaMiddleware, getDailyUsage, recordUsage } from './services/usage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const HEARTBEAT_INTERVAL_MS = 20_000;
const BOSS_QUESTION_SECONDS = 15;
const RAID_DURATION_SECONDS = 5 * 60;
const DEFAULT_FREE_CHAT_NUDGE_MS = 5 * 60 * 1000;

const BOSS_HYPE_INTROS = [
  "J'espère pour toi que tu es prêt car moi je rigole pas !",
  "Mode Rouge activé ! J'espère pour toi que tu es prêt car moi je rigole pas !",
  "Finie la rigolade, je passe en Mode Rouge ! Accroche-toi, zéro indice !",
  "Transformation en tuteur ultra-sérieux ! Prépare-toi, je ne vais rien laisser passer !"
];

function pickBossHypeIntro() {
  return BOSS_HYPE_INTROS[Math.floor(Math.random() * BOSS_HYPE_INTROS.length)];
}

/**
 * Comparaison en temps constant du DEVICE_TOKEN pour prévenir les attaques temporelles.
 */
export function verifyDeviceToken(providedToken, expectedToken) {
  if (!expectedToken || !providedToken) return false;
  const a = Buffer.from(String(providedToken));
  const b = Buffer.from(String(expectedToken));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Extrait le jeton d'authentification depuis :
 * 1) Header HTTP `Authorization: Bearer <DEVICE_TOKEN>` (prioritaire, utilisé par l'ESP32-S3)
 * 2) Query param `?token=<DEVICE_TOKEN>` (utilisé par les clients WebSocket navigateur)
 */
export function extractWsToken(req) {
  const authHeader = req.headers?.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  try {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    return parsedUrl.searchParams.get('token') || '';
  } catch {
    return '';
  }
}

/**
 * Construit et câble l'application Express + serveur HTTP + WebSocket (/ws).
 */
export function createTuteurServer(options = {}) {
  const db = options.db || initDb(options.dbPath || process.env.DB_PATH || './data/tuteur.db');
  const provider = options.provider || createAIProvider(options.aiConfig);
  const searchProvider = options.searchProvider || createPerplexitySearchProvider(options.searchConfig);
  const ttsProvider = options.ttsProvider || createElevenLabsProvider(options.ttsConfig);
  const deviceToken = options.deviceToken ?? process.env.DEVICE_TOKEN ?? 'dev-local-token';
  const maxRequests = options.maxRequests ?? undefined;
  const freeChatNudgeMs =
    Number.isFinite(options.freeChatNudgeMs) && options.freeChatNudgeMs > 0
      ? options.freeChatNudgeMs
      : DEFAULT_FREE_CHAT_NUDGE_MS;

  if (!process.env.DEVICE_TOKEN && !options.deviceToken) {
    console.warn(
      '[Sécurité] DEVICE_TOKEN absent de .env : utilisation du token de développement "dev-local-token".'
    );
  }

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(PUBLIC_DIR));

  // État temps réel partagé (synchronisé en miroir entre ESP32-S3 et simulateur 360x360)
  const sharedState = {
    emotion: 'idle',
    mode: 'libre',
    strict: false,
    profileId: 'default',
    nodeId: getNextNodeToReview(db, 'default')?.id || null,
    battery: 85,
    lowBatteryAlerted: false,
    pomodoro: {
      active: false,
      running: false,
      phase: 'work',
      cycle: 1,
      totalCycles: 2,
      workMinutes: 25,
      breakMinutes: 5,
      profileTag: 'Standard',
      totalSeconds: 25 * 60,
      remainingSeconds: 25 * 60,
      updatedAt: Date.now()
    },
    breathing: {
      active: false,
      durationSeconds: 60,
      startedAt: null
    },
    boss: {
      active: false,
      nodeId: null,
      streak: 0,
      userScore: 0,
      bossScore: 0,
      required: 3,
      winner: null,
      timerSeconds: BOSS_QUESTION_SECONDS,
      questionStartedAt: null
    },
    raid: {
      active: false,
      phase: 'idle', // 'idle' | 'choose_topic' | 'playing'
      durationSeconds: RAID_DURATION_SECONDS,
      startedAt: null,
      userScore: 0,
      bossScore: 0,
      round: 0,
      targetScore: 5,
      winner: null,
      topic: '',
      customTopic: '',
      topicNodeIds: [],
      choices: [],
      visitedNodeIds: []
    },
    isProcessingTurn: false,
    lastProcessingMessage: '',
    lastCrowdWarningAt: 0,
    bossOfferPendingNodeId: null,
    raidOfferPending: false,
    pendingFocusExit: null,
    freeChatSession: {
      startedAt: null,
      lastMessageAt: null,
      messageCount: 0,
      lastNudgeAt: null,
      nudgeCount: 0,
      pendingOfferActive: false,
      pendingOfferNodeId: null
    },
    // Historique en RAM par profil enfant (chargé depuis SQLite pour éviter tout mélange Wissem/Jessim)
    historyByProfile: new Map()
  };

  const FREE_CHAT_IDLE_RESET_MS = 15 * 60 * 1000;

  function resetFreeChatSession() {
    sharedState.freeChatSession = {
      startedAt: null,
      lastMessageAt: null,
      messageCount: 0,
      lastNudgeAt: null,
      nudgeCount: 0,
      pendingOfferActive: false,
      pendingOfferNodeId: null
    };
  }

  function syncFreeChatSessionForMode(nextMode) {
    if (nextMode !== 'libre') {
      resetFreeChatSession();
    }
    // En mode libre, le chrono des 5 min ne démarre qu'au 1er vrai message échangé (pas pendant l'attente à vide)
  }

  function computeFreeChatNudge(mode, profileId = sharedState.profileId) {
    if (
      mode !== 'libre' ||
      sharedState.pomodoro.active ||
      sharedState.boss.active ||
      sharedState.raid.active
    ) {
      return null;
    }
    const now = Date.now();
    const s = sharedState.freeChatSession;

    // Si aucun message encore échangé, ou longue pause > 15 min : on démarre une nouvelle session libre
    if (!s.startedAt || (s.lastMessageAt && now - s.lastMessageAt > FREE_CHAT_IDLE_RESET_MS)) {
      s.startedAt = now;
      s.lastMessageAt = now;
      s.messageCount = 1;
      s.lastNudgeAt = null;
      return null;
    }

    s.lastMessageAt = now;
    s.messageCount += 1;

    const elapsedMs = now - s.startedAt;
    const sinceLastNudgeMs = s.lastNudgeAt ? now - s.lastNudgeAt : elapsedMs;

    if (s.messageCount >= 2 && elapsedMs >= freeChatNudgeMs && sinceLastNudgeMs >= freeChatNudgeMs) {
      return {
        shouldNudge: true,
        elapsedMinutes: Math.max(5, Math.floor(elapsedMs / 60_000)),
        suggestedNode: getNextNodeToReview(db, profileId) || null
      };
    }
    return null;
  }

  function markFreeChatNudgeDelivered(nudgeInfo) {
    if (!nudgeInfo?.triggered) return;
    sharedState.freeChatSession.lastNudgeAt = Date.now();
    sharedState.freeChatSession.nudgeCount += 1;
    sharedState.freeChatSession.pendingOfferActive = true;
    sharedState.freeChatSession.pendingOfferNodeId = nudgeInfo.suggestedNodeId || null;
  }

  function getProfileHistory(profileId = sharedState.profileId) {
    const pid = profileId || 'default';
    if (!sharedState.historyByProfile.has(pid)) {
      const loaded = getRecentChatHistory(db, 10, pid).map((h) => ({
        role: h.role,
        content: h.content
      }));
      sharedState.historyByProfile.set(pid, loaded);
    }
    return sharedState.historyByProfile.get(pid);
  }

  function pushProfileHistory(profileId, role, content) {
    const hist = getProfileHistory(profileId);
    hist.push({ role, content: String(content).slice(0, 600) });
    if (hist.length > 10) {
      sharedState.historyByProfile.set(profileId || 'default', hist.slice(-10));
    }
  }

  const STOP_COMMAND_RE = /^(stop|arr[êe]te|stop\s+arr[êe]te|arr[êe]te\s+tout|quitter|pause|annuler?)\b[!.\s]*$/i;
  const AFFIRMATIVE_RE = /^(oui|ouais|yep|ok|okay|go|vas[- ]?y|c[' ]?est parti|carr[ée]ment|grave|chiche|je suis pr[êe]t|je suis l[àa]|on reprend|on tente|allons[- ]?y|let'?s go|recommence|on recommence|retente|on retente|rejoue|encore|r[ée]essaie|un autre essai)\b/i;
  const KEEP_FOCUS_RE = /^(non|nan|nope|je continue|on continue|finalement non|annule|je reste|pas grave|c[' ]?est bon je continue)\b/i;
  const EXPLICIT_BOSS_RE = /\b(boss final|mode rouge|tuteur s[ée]rieux|mode s[ée]rieux)\b/i;

  function getLivePomodoro() {
    if (!sharedState.pomodoro.running) {
      return {
        active: Boolean(sharedState.pomodoro.active),
        running: false,
        phase: sharedState.pomodoro.phase || 'work',
        remainingSeconds: sharedState.pomodoro.remainingSeconds,
        remainingMinutes: sharedState.pomodoro.remainingSeconds / 60
      };
    }
    const elapsedSec = (Date.now() - sharedState.pomodoro.updatedAt) / 1000;
    const remainingSeconds = Math.max(0, Math.round(sharedState.pomodoro.remainingSeconds - elapsedSec));
    const isWorkGuardActive = remainingSeconds > 0 && sharedState.pomodoro.phase === 'work';
    return {
      active: Boolean(sharedState.pomodoro.active),
      // La garde anti-distraction ne s'applique QUE pendant la phase 'work' (jamais pendant la pause !)
      running: isWorkGuardActive,
      phase: sharedState.pomodoro.phase || 'work',
      remainingSeconds,
      remainingMinutes: remainingSeconds / 60
    };
  }

  function getLiveRaid() {
    const baseScore = {
      phase: sharedState.raid.phase || (sharedState.raid.active ? 'playing' : 'idle'),
      userScore: Number(sharedState.raid.userScore || 0),
      bossScore: Number(sharedState.raid.bossScore || 0),
      round: Number(sharedState.raid.round || 0),
      targetScore: Number(sharedState.raid.targetScore || 5),
      winner: sharedState.raid.winner || null,
      topic: sharedState.raid.topic || sharedState.raid.customTopic || '',
      customTopic: sharedState.raid.customTopic || '',
      choices: Array.isArray(sharedState.raid.choices) ? sharedState.raid.choices : []
    };
    if (!sharedState.raid.active) {
      return { active: false, durationSeconds: RAID_DURATION_SECONDS, remainingSeconds: 0, ...baseScore };
    }
    if (sharedState.raid.phase === 'choose_topic' || !sharedState.raid.startedAt) {
      return {
        active: true,
        durationSeconds: sharedState.raid.durationSeconds,
        remainingSeconds: sharedState.raid.durationSeconds,
        startedAt: null,
        ...baseScore
      };
    }
    const elapsedSec = (Date.now() - sharedState.raid.startedAt) / 1000;
    const remainingSeconds = Math.max(0, Math.round(sharedState.raid.durationSeconds - elapsedSec));
    if (remainingSeconds <= 0) {
      sharedState.raid.active = false;
      sharedState.raid.phase = 'idle';
      sharedState.raid.startedAt = null;
      const w =
        baseScore.userScore > baseScore.bossScore
          ? 'user'
          : baseScore.bossScore > baseScore.userScore
            ? 'boss'
            : 'draw';
      sharedState.raid.winner = w;
      return {
        active: false,
        durationSeconds: RAID_DURATION_SECONDS,
        remainingSeconds: 0,
        ...baseScore,
        phase: 'idle',
        winner: w
      };
    }
    return {
      active: true,
      durationSeconds: sharedState.raid.durationSeconds,
      remainingSeconds,
      startedAt: sharedState.raid.startedAt,
      ...baseScore
    };
  }

  function buildRaidTopicChoices(profileId) {
    const allNodes = listNodes(db, profileId);
    const byCourse = new Map();
    for (const n of allNodes) {
      const course = (n.course_title || (n.type === 'cours' ? n.titre : '') || 'Mes fiches de cours').trim();
      if (!byCourse.has(course)) byCourse.set(course, []);
      byCourse.get(course).push(n);
    }
    const courseEntries = Array.from(byCourse.entries()).map(([title, nodes]) => ({
      id: `course:${title}`,
      label: title,
      kind: 'course',
      nodeIds: nodes.map((n) => n.id),
      weakCount: nodes.filter((n) => n.score_maitrise <= 1).length
    }));
    courseEntries.sort((a, b) => b.weakCount - a.weakCount || b.nodeIds.length - a.nodeIds.length);

    if (courseEntries.length >= 2) {
      return [courseEntries[0], courseEntries[1]];
    }
    if (courseEntries.length === 1) {
      const single = courseEntries[0];
      const fallbackSubject = /g[ée]o|histoire/i.test(single.label)
        ? 'Mathématiques & Logique'
        : 'Culture générale & Sciences';
      return [
        single,
        { id: `custom:${fallbackSubject}`, label: fallbackSubject, kind: 'custom', nodeIds: [] }
      ];
    }
    return [
      { id: 'custom:Mathématiques & Calcul', label: 'Mathématiques & Calcul', kind: 'custom', nodeIds: [] },
      { id: 'custom:Culture générale & Sciences', label: 'Culture générale & Sciences', kind: 'custom', nodeIds: [] }
    ];
  }

  function resolveRaidTopicChoice(userText, choices = [], profileId = 'default') {
    const clean = String(userText || '').trim();
    const norm = clean.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

    if (/^(1|un|num[ée]ro\s*1|choix\s*1|le premier|la premi[èe]re|mes fiches|mes cours)\b/i.test(norm) && choices[0]) {
      return choices[0];
    }
    if (/^(2|deux|num[ée]ro\s*2|choix\s*2|le deuxi[èe]me|la deuxi[èe]me|le second)\b/i.test(norm) && choices[1]) {
      return choices[1];
    }

    for (const c of choices) {
      const cNorm = c.label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const words = cNorm.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
      if (words.some((w) => norm.includes(w)) || norm.includes(cNorm)) {
        return c;
      }
    }

    const allNodes = listNodes(db, profileId);
    const matchingNodes = allNodes.filter((n) => {
      const blob = `${n.course_title || ''} ${n.titre || ''}`
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
      return norm
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3)
        .some((w) => blob.includes(w));
    });
    if (matchingNodes.length > 0) {
      const label = matchingNodes[0].course_title || matchingNodes[0].titre;
      return { id: `course:${label}`, label, kind: 'course', nodeIds: matchingNodes.map((n) => n.id) };
    }

    const cleanedTopic = clean
      .replace(/^(je veux|je choisis|on fait|fais[- ]moi|plut[ôo]t|sur|en|la|le|les|du|de la|des)\s+/gi, '')
      .trim()
      .slice(0, 80);
    return {
      id: `custom:${cleanedTopic || 'Culture générale'}`,
      label: cleanedTopic || 'Culture générale',
      kind: 'custom',
      nodeIds: []
    };
  }

  function pickNextRaidNode(profileId, currentNodeId = null) {
    if (sharedState.raid.customTopic) return null;
    const allowedIds = Array.isArray(sharedState.raid.topicNodeIds) && sharedState.raid.topicNodeIds.length > 0
      ? new Set(sharedState.raid.topicNodeIds)
      : null;
    const allProfileNodes = listNodes(db, profileId);
    const scoped = allowedIds ? allProfileNodes.filter((n) => allowedIds.has(n.id)) : allProfileNodes;
    const weakPool = scoped.filter((n) => n.score_maitrise <= 1);
    const pool = weakPool.length > 0 ? weakPool : scoped;
    if (pool.length === 0) return null;
    const visited = new Set(sharedState.raid.visitedNodeIds || []);
    const fresh = pool.find((n) => !visited.has(n.id) && n.id !== currentNodeId);
    if (fresh) return fresh;
    const other = pool.find((n) => n.id !== currentNodeId);
    return other || pool[0];
  }

  function persistChallengeRecord({ challengeType, topic, userScore, bossScore, targetScore, winner, startedAt }) {
    const pid = sharedState.profileId || 'default';
    const prof = getProfileById(db, pid);
    const speakerName = prof?.memory?.nom || prof?.name || 'Enfant';
    const durationSec = startedAt ? Math.max(1, Math.round((Date.now() - startedAt) / 1000)) : 0;
    recordChallengeResult(db, {
      profileId: pid,
      speakerName,
      challengeType,
      topic: topic || 'Révision',
      userScore,
      bossScore,
      targetScore,
      winner,
      durationSec
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  const xiaozhiWss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  function broadcast(payload, excludeWs = null) {
    const serialized = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  function pushHistory(role, content, profileId = sharedState.profileId) {
    pushProfileHistory(profileId, role, content);
  }

  // --- Authentification stricte lors de l'upgrade WebSocket sur /ws et /ws-xiaozhi ---
  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const isXiaozhi = pathname === '/ws-xiaozhi' || pathname.startsWith('/ws-xiaozhi/');
    const isMirror = pathname === '/ws' || pathname.startsWith('/ws/');

    if (!isXiaozhi && !isMirror) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const token = extractWsToken(req);
    if (!verifyDeviceToken(token, deviceToken)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\n\r\nInvalid DEVICE_TOKEN');
      socket.destroy();
      return;
    }

    const targetWss = isXiaozhi ? xiaozhiWss : wss;
    targetWss.handleUpgrade(req, socket, head, (ws) => {
      targetWss.emit('connection', ws, req);
    });
  });

  // --- Heartbeat Ping/Pong toutes les 20s (détection rapide des coupures Wi-Fi ESP32) ---
  const heartbeatInterval = setInterval(() => {
    for (const pool of [wss.clients, xiaozhiWss.clients]) {
      for (const ws of pool) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatInterval.unref?.();

  // --- Gestion des connexions matérielles Xiaozhi-ESP32 (/ws-xiaozhi) ---
  function getParisTzOffsetMinutes(now = new Date()) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Europe/Paris',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      }).formatToParts(now);
      const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
      const parisUtcMs = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
      return Math.round((parisUtcMs - now.getTime()) / 60000);
    } catch {
      return 60;
    }
  }

  function buildCompactCoursesForDevice(profileId) {
    const nodes = listNodes(db, profileId);
    if (!nodes.length) return [];
    const grouped = new Map();
    for (const n of nodes) {
      const subject = String(n.course_title || n.titre || 'Cours').trim().slice(0, 34);
      const key = subject.toLowerCase();
      if (!grouped.has(key)) grouped.set(key, { t: subject, n: 0, m: 0, c: [] });
      const g = grouped.get(key);
      g.n += 1;
      const score = Number(n.score_maitrise || 0);
      if (score >= 3) g.m += 1;
      if (g.c.length < 8) {
        g.c.push({
          id: String(n.id),
          t: String(n.titre || '').trim().slice(0, 36),
          s: Math.max(0, Math.min(3, Math.round(score)))
        });
      }
    }
    return Array.from(grouped.values()).slice(0, 6);
  }

  function buildXiaozhiSyncPayload(includeCourses = false, req = null) {
    const gami = getProfileGamification(db, sharedState.profileId);
    const companion = getCompanionSettings(db);
    const otaMeta = readOtaMetadata();
    const now = new Date();
    let otaUrl = '';
    if (otaMeta && req) {
      const forwardedProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
      const isSecure = forwardedProto === 'https' || req?.socket?.encrypted === true;
      const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
      if (host) {
        otaUrl = `${isSecure ? 'https' : 'http'}://${host}/xiaozhi/ota/firmware.bin?token=${encodeURIComponent(deviceToken || '')}`;
      }
    }
    const payload = {
      emotion: sharedState.emotion,
      mode: sharedState.breathing.active
        ? 'pause'
        : sharedState.pomodoro.running
          ? 'focus'
          : sharedState.mode,
      companion_name: companion.name,
      active_profile_name: getProfileById(db, sharedState.profileId)?.name || '',
      volume: companion.volume,
      brightness: companion.brightness,
      auto_brightness: companion.autoBrightness,
      touch_sensitivity: companion.touchSensitivity,
      language: companion.language,
      auto_sleep_min: companion.autoSleepMinutes,
      accessory: gami.equippedAccessory || 'none',
      xp: gami.xp || 0,
      level: gami.level || 1,
      streak: gami.streakDays || 0,
      battery: sharedState.battery,
      epoch_s: Math.floor(now.getTime() / 1000),
      tz_offset_min: getParisTzOffsetMinutes(now),
      strict: Boolean(sharedState.strict || sharedState.boss.active || sharedState.raid.active),
      ota_version: otaMeta?.version || '',
      ota_url: otaUrl
    };
    if (includeCourses) {
      payload.courses = buildCompactCoursesForDevice(sharedState.profileId);
    }
    return payload;
  }

  function broadcastXiaozhiSync(override = {}) {
    for (const client of xiaozhiWss.clients) {
      if (client.readyState === WebSocket.OPEN && typeof client.sendPelucheSync === 'function') {
        client.sendPelucheSync(override);
      }
    }
  }

  xiaozhiWss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const handle = attachXiaozhiConnection({
      ws,
      req,
      provider,
      ttsProvider,
      audioConverter: options.xiaozhiAudioConverter,
      voiceEnergyMeter: options.xiaozhiVoiceEnergyMeter,
      silenceAutoSendMs: options.xiaozhiSilenceAutoSendMs,
      initialDiscussionActive: options.xiaozhiInitialDiscussionActive ?? false,
      getTtsConfig: () => getSavedTtsConfig(db),
      getKnownProfileNames: () => listProfiles(db).map((p) => p.name).filter(Boolean),
      getSyncState: (opts) => buildXiaozhiSyncPayload(Boolean(opts?.includeCourses), opts?.req || req),
      onEmotionChange(emotion) {
        sharedState.emotion = emotion;
        broadcast({ type: 'state_sync', emotion, source: 'esp32_xiaozhi' });
      },
      onPelucheAction(actionPayload, ctx = {}) {
        const act = String(actionPayload?.peluche_action || '');
        const actionReq = ctx?.req || req;
        if (act === 'start_discussion' || act === 'set_mode') {
          const nextMode = normalizeMode(actionPayload.mode || 'libre');
          sharedState.mode = nextMode;
          sharedState.strict = false;
          sharedState.boss.active = false;
          sharedState.raid.active = false;
          sharedState.breathing.active = false;
          sharedState.emotion = nextMode === 'histoire' || nextMode === 'langue' ? 'happy' : 'idle';
          syncFreeChatSessionForMode(nextMode);
          broadcast({
            type: 'state_sync',
            mode: sharedState.mode,
            emotion: sharedState.emotion,
            strict: false,
            source: 'esp32_menu'
          });
        } else if (act === 'stop_discussion') {
          sharedState.strict = false;
          sharedState.boss.active = false;
          sharedState.raid.active = false;
          sharedState.emotion = 'idle';
          broadcast({ type: 'stop_discussion', source: 'esp32_stop' });
          broadcast({
            type: 'state_sync',
            mode: sharedState.mode,
            emotion: 'idle',
            strict: false,
            source: 'esp32_stop'
          });
        } else if (act === 'set_volume') {
          const updated = updateCompanionSettings(db, { volume: Number(actionPayload.volume) });
          broadcast({ type: 'companion_updated', companion: updated, source: 'esp32_settings' });
        } else if (act === 'set_companion_name') {
          const updated = updateCompanionSettings(db, { name: String(actionPayload.name || '') });
          broadcast({ type: 'companion_updated', companion: updated, source: 'esp32_settings' });
        } else if (act === 'set_brightness') {
          const updated = updateCompanionSettings(db, { brightness: Number(actionPayload.brightness) });
          broadcast({ type: 'companion_updated', companion: updated, source: 'esp32_settings' });
        } else if (act === 'set_auto_brightness') {
          const val = actionPayload.auto_brightness === true || actionPayload.auto_brightness === 'true' || actionPayload.auto_brightness === 1 || actionPayload.auto_brightness === '1';
          const updated = updateCompanionSettings(db, { autoBrightness: val });
          broadcast({ type: 'companion_updated', companion: updated, source: 'esp32_settings' });
        } else if (act === 'set_touch_sensitivity') {
          const updated = updateCompanionSettings(db, { touchSensitivity: Number(actionPayload.touch_sensitivity) });
          broadcast({ type: 'companion_updated', companion: updated, source: 'esp32_settings' });
        } else if (act === 'set_language') {
          const updated = updateCompanionSettings(db, { language: String(actionPayload.language || 'fr') });
          broadcast({ type: 'companion_updated', companion: updated, source: 'esp32_settings' });
        } else if (act === 'set_auto_sleep') {
          const updated = updateCompanionSettings(db, { autoSleepMinutes: Number(actionPayload.auto_sleep_min) });
          broadcast({ type: 'companion_updated', companion: updated, source: 'esp32_settings' });
        } else if (act === 'wake_listen') {
          return { emotion: 'listening' };
        } else if (act === 'check_ota') {
          return buildXiaozhiSyncPayload(false, actionReq);
        } else if (act === 'start_node_mode') {
          const nextMode = normalizeMode(actionPayload.mode || 'quiz');
          const targetNode = actionPayload.nodeId ? getNodeById(db, String(actionPayload.nodeId)) : null;
          if (targetNode) sharedState.nodeId = targetNode.id;
          sharedState.mode = nextMode === 'challenge' ? 'quiz' : nextMode;
          sharedState.strict = nextMode === 'challenge';
          sharedState.breathing.active = false;
          sharedState.emotion = nextMode === 'challenge' ? 'serious' : 'happy';
          syncFreeChatSessionForMode(sharedState.mode);
          broadcast({
            type: 'state_sync',
            mode: sharedState.mode,
            nodeId: sharedState.nodeId,
            emotion: sharedState.emotion,
            strict: sharedState.strict,
            source: 'esp32_courses'
          });
        } else if (act === 'set_accessory') {
          const accId = String(actionPayload.accessory || 'none');
          try {
            const gami = equipAccessory(db, sharedState.profileId, accId);
            broadcast({ type: 'gamification_updated', profileId: sharedState.profileId, gamification: gami });
          } catch {
            // Si verrouillé côté XP, on ignore silencieusement et renvoie l'état actuel
          }
        } else if (act === 'start_defi') {
          sharedState.mode = 'quiz';
          sharedState.strict = true;
          sharedState.breathing.active = false;
          sharedState.emotion = 'serious';
          broadcast({ type: 'state_sync', mode: 'quiz', emotion: 'serious', strict: true, source: 'esp32_menu' });
        } else if (act === 'toggle_focus') {
          const nextRunning = !sharedState.pomodoro.running;
          sharedState.pomodoro.active = nextRunning;
          sharedState.pomodoro.running = nextRunning;
          sharedState.pomodoro.updatedAt = Date.now();
          sharedState.breathing.active = false;
          broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, source: 'esp32_menu' });
        } else if (act === 'toggle_pause') {
          sharedState.breathing.active = !sharedState.breathing.active;
          sharedState.breathing.startedAt = sharedState.breathing.active ? Date.now() : null;
          broadcast({ type: 'breathing', breathing: sharedState.breathing, source: 'esp32_menu' });
        } else if (act === 'request_courses') {
          return buildXiaozhiSyncPayload(true, actionReq);
        }
        return buildXiaozhiSyncPayload(act === 'set_mode' || act === 'start_discussion', actionReq);
      },
      async onUserTranscript(text, { deviceId }) {
        const activePid = sharedState.profileId;
        const activeMode = sharedState.mode;

        broadcast({
          type: 'user_echo',
          text,
          mode: activeMode,
          strict: sharedState.strict,
          source: `esp32:${deviceId}`
        });

        // Mode Dodo (couvre-feu horaire) -> 0 token LLM !
        const sleepStatus = getSleepScheduleStatus(getUserMemory(db, activePid));
        if (sleepStatus.active && !(sleepStatus.allowStory && activeMode === 'histoire')) {
          const childMem = getUserMemory(db, activePid);
          const childName = childMem?.nom && childMem.nom !== 'Étudiant' ? ` ${childMem.nom}` : '';
          const sleepReply = {
            text: `Chut${childName}, il est l'heure de faire dodo ! On se retrouve demain matin en pleine forme !`,
            emotion: 'idle',
            mode: activeMode,
            sleepMode: true,
            latencyMs: 0
          };
          broadcast({ type: 'tutor_reply', ...sleepReply });
          return sleepReply;
        }

        const freeChatNudge = computeFreeChatNudge(activeMode, activePid);
        let finalReply = null;

        await handleTutorTurn({
          db,
          provider,
          searchProvider,
          message: text,
          mode: activeMode,
          nodeId: sharedState.nodeId,
          profileId: activePid,
          history: getProfileHistory(activePid),
          maxRequests,
          strict: sharedState.strict,
          pomodoro: getLivePomodoro(),
          boss: sharedState.boss,
          raid: getLiveRaid(),
          freeChatNudge,
          battery: sharedState.battery,
          onReply(reply) {
            finalReply = reply;
            sharedState.emotion = reply.emotion;
            if (reply.nodeId) sharedState.nodeId = reply.nodeId;
            if (reply.profileId && reply.profileId !== sharedState.profileId) {
              sharedState.profileId = reply.profileId;
              sharedState.nodeId = reply.nodeId || getNextNodeToReview(db, reply.profileId)?.id || null;
              resetFreeChatSession();
            }
            if (reply.switchedProfile) {
              broadcast({
                type: 'profile_changed',
                profileId: reply.switchedProfile.id,
                nodeId: sharedState.nodeId,
                profile: reply.switchedProfile,
                profiles: listProfiles(db),
                memory: reply.switchedProfile.memory,
                autoSwitched: true
              });
            }
            if (reply.proactiveStudyNudge?.triggered) {
              markFreeChatNudgeDelivered(reply.proactiveStudyNudge);
            }
            if (reply.languageChanged) {
              const comp = getCompanionSettings(db);
              broadcast({ type: 'companion_updated', companion: comp, languageChanged: reply.languageChanged });
              broadcastXiaozhiSync({ language: comp.language });
            }
            pushHistory('user', text, reply.profileId || activePid);
            pushHistory('assistant', reply.text, reply.profileId || activePid);
            broadcast({ type: 'tutor_reply', ...reply });
          },
          onAsyncUpdate(asyncResult) {
            broadcast({
              type: 'graph_updated',
              updatedNode: asyncResult.updatedNode,
              masteryDelta: asyncResult.masteryDelta,
              usage: asyncResult.usage
            });
            if (asyncResult.updatedMemory) {
              broadcast({
                type: 'memory_updated',
                profileId: asyncResult.profileId || activePid,
                memory: asyncResult.updatedMemory,
                profiles: listProfiles(db)
              });
            }
            if (asyncResult.parentAlert) {
              broadcast({
                type: 'parent_alert',
                alert: asyncResult.parentAlert,
                unreadAlerts: countUnreadAlerts(db)
              });
            }
            broadcast({
              type: 'gamification_updated',
              profileId: asyncResult.profileId || activePid,
              gamification: getProfileGamification(db, asyncResult.profileId || activePid)
            });
          }
        });

        return finalReply;
      }
    });
    ws.sendPelucheSync = handle.sendPelucheSync;
    ws._pelucheSession = handle;
  });

  // --- Gestion des connexions WebSocket (/ws) ---
  wss.on('connection', (ws) => {
    const clientId = crypto.randomBytes(4).toString('hex');
    ws.clientId = clientId;
    ws.isAlive = true;
    ws.audioSession = null;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const livePomo = getLivePomodoro();
    const liveRaid = getLiveRaid();

    // Envoi immédiat de l'état courant au client qui vient de se connecter
    ws.send(
      JSON.stringify({
        type: 'connected',
        clientId,
        provider: provider.name,
        model: provider.model,
        webSearch: {
          enabled: Boolean(searchProvider.isConfigured),
          provider: searchProvider.name,
          model: searchProvider.model
        },
        tts: {
          enabled: Boolean(ttsProvider.isConfigured),
          provider: ttsProvider.name,
          modelId: ttsProvider.modelId,
          ...getSavedTtsConfig(db)
        },
        state: {
          emotion: sharedState.emotion,
          mode: sharedState.mode,
          strict: sharedState.strict,
          profileId: sharedState.profileId,
          nodeId: sharedState.nodeId,
          battery: sharedState.battery,
          pomodoro: {
            ...sharedState.pomodoro,
            running: livePomo.running,
            remainingSeconds: livePomo.remainingSeconds
          },
          breathing: sharedState.breathing,
          boss: sharedState.boss,
          raid: liveRaid
        },
        profiles: listProfiles(db),
        focusPlan: computeFocusPlan(getUserMemory(db, sharedState.profileId)),
        gamification: getProfileGamification(db, sharedState.profileId),
        sleep: getSleepScheduleStatus(getUserMemory(db, sharedState.profileId)),
        upcomingExams: getUpcomingExams(db, sharedState.profileId),
        unreadAlerts: countUnreadAlerts(db),
        usage: getDailyUsage(db, maxRequests)
      })
    );

    ws.on('message', async (data, isBinary) => {
      // =======================================================================
      // 1. HANDLER FRAMES BINAIRES (Flux Audio Opus Xiaozhi-ESP32)
      //    Règle sécurité : JAMAIS d'écriture audio brute sur disque.
      // =======================================================================
      if (isBinary) {
        const frameBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (!ws.audioSession) {
          ws.audioSession = provider.createAudioStreamSession({
            clientId,
            mode: sharedState.mode,
            nodeId: sharedState.nodeId
          });
          sharedState.emotion = 'listening';
          broadcast({
            type: 'state_sync',
            emotion: 'listening',
            source: 'esp32_audio',
            codec: 'opus'
          });
        }

        const frameStatus = provider.handleOpusFrame(ws.audioSession, frameBuffer);
        if (frameStatus.framesReceived % 10 === 1) {
          broadcast(
            {
              type: 'audio_activity',
              clientId,
              codec: 'opus',
              framesReceived: frameStatus.framesReceived,
              bytesReceived: frameStatus.bytesReceived
            },
            ws
          );
        }
        return;
      }

      // =======================================================================
      // 2. HANDLER MESSAGES JSON TEMPS RÉEL
      // =======================================================================
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        ws.send(JSON.stringify({ type: 'error', message: 'Message JSON invalide.' }));
        return;
      }

      switch (msg.type) {
        case 'ping': {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          break;
        }

        case 'audio_start': {
          ws.audioSession = provider.createAudioStreamSession({
            clientId,
            mode: sharedState.mode,
            nodeId: sharedState.nodeId
          });
          sharedState.emotion = 'listening';
          broadcast({ type: 'state_sync', emotion: 'listening', source: clientId });
          break;
        }

        case 'audio_end': {
          const summary = provider.closeAudioStreamSession(ws.audioSession);
          ws.audioSession = null;
          sharedState.emotion = sharedState.strict ? 'serious' : 'thinking';
          broadcast({ type: 'state_sync', emotion: sharedState.emotion, audioSummary: summary });
          break;
        }

        case 'tap': {
          // Si la peluche attend le retour de l'enfant après une pause Focus, un tap lance le bloc suivant !
          if (sharedState.pomodoro.active && sharedState.pomodoro.phase === 'waiting_resume') {
            sharedState.pomodoro.phase = 'work';
            sharedState.pomodoro.running = true;
            sharedState.pomodoro.totalSeconds = sharedState.pomodoro.workMinutes * 60;
            sharedState.pomodoro.remainingSeconds = sharedState.pomodoro.workMinutes * 60;
            sharedState.pomodoro.updatedAt = Date.now();
            sharedState.emotion = 'happy';

            broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, source: clientId });
            broadcast({
              type: 'tutor_reply',
              text: `Top, tu es de retour ! C'est parti pour le bloc ${sharedState.pomodoro.cycle} sur ${sharedState.pomodoro.totalCycles} (${sharedState.pomodoro.workMinutes} min) !`,
              emotion: 'happy',
              mode: sharedState.mode,
              latencyMs: 0
            });
            break;
          }

          sharedState.emotion = 'surprised';
          broadcast({
            type: 'tap',
            x: Number(msg.x) || 180,
            y: Number(msg.y) || 180,
            emotion: 'surprised',
            source: clientId,
            ts: Date.now()
          });
          break;
        }

        case 'stop_discussion': {
          sharedState.strict = false;
          sharedState.boss.active = false;
          sharedState.raid.active = false;
          sharedState.emotion = 'idle';
          for (const client of xiaozhiWss.clients) {
            if (client.readyState === WebSocket.OPEN && client._pelucheSession) {
              client._pelucheSession.state.discussionActive = false;
              client._pelucheSession.state.lastStopDiscussionAt = Date.now();
              client._pelucheSession.abortCurrentTts();
              client._pelucheSession.sendPelucheSync({ discussion_active: false, emotion: 'idle', listen_countdown_ms: 0 });
            }
          }
          broadcast({ type: 'stop_discussion', source: clientId });
          broadcast({ type: 'state_sync', mode: sharedState.mode, emotion: 'idle', strict: false, source: clientId });
          break;
        }

        case 'set_state': {
          if (msg.emotion) sharedState.emotion = String(msg.emotion);
          if (msg.mode) {
            sharedState.mode = normalizeMode(msg.mode);
            syncFreeChatSessionForMode(sharedState.mode);
          }
          if (typeof msg.strict === 'boolean') {
            sharedState.strict = msg.strict;
            if (msg.strict && !msg.emotion) sharedState.emotion = 'serious';
          }
          if (msg.nodeId !== undefined) sharedState.nodeId = msg.nodeId || null;
          if (msg.profileId && getProfileById(db, msg.profileId)) {
            if (msg.profileId !== sharedState.profileId) {
              resetFreeChatSession();
              sharedState.profileId = msg.profileId;
              sharedState.nodeId = getNextNodeToReview(db, msg.profileId)?.id || null;
            }
          }

          broadcast({
            type: 'state_sync',
            emotion: sharedState.emotion,
            mode: sharedState.mode,
            strict: sharedState.strict,
            profileId: sharedState.profileId,
            nodeId: sharedState.nodeId,
            source: clientId
          });
          broadcastXiaozhiSync();
          break;
        }

        case 'set_profile': {
          const target = msg.profileId ? getProfileById(db, msg.profileId) : null;
          if (!target) break;
          if (target.id !== sharedState.profileId) {
            resetFreeChatSession();
          }
          sharedState.profileId = target.id;
          sharedState.nodeId = getNextNodeToReview(db, target.id)?.id || null;
          broadcast({
            type: 'profile_changed',
            profileId: target.id,
            nodeId: sharedState.nodeId,
            profile: target,
            profiles: listProfiles(db),
            memory: target.memory
          });
          broadcastXiaozhiSync();
          break;
        }

        case 'device_telemetry': {
          if (Number.isFinite(Number(msg.battery))) {
            sharedState.battery = Math.max(0, Math.min(100, Math.round(Number(msg.battery))));
          }
          broadcast({
            type: 'device_telemetry',
            battery: sharedState.battery,
            source: clientId
          });

          // Alerte vocale fatiguée automatique dès que la batterie descend à <= 10 % (hystérésis à > 15 %)
          if (sharedState.battery <= 10 && !sharedState.lowBatteryAlerted) {
            sharedState.lowBatteryAlerted = true;
            sharedState.emotion = 'idle';
            const mem = getUserMemory(db, sharedState.profileId);
            const childName = mem?.nom && mem.nom !== 'Étudiant' ? ` ${mem.nom}` : '';
            const tiredText = `Ouaaah... bip-bip ! Oh là là${childName}, je viens de bâiller, il ne me reste plus que ${sharedState.battery} pour cent de batterie ! Tu peux me brancher pour me recharger s'il te plaît ?`;

            broadcast({
              type: 'state_sync',
              emotion: 'idle',
              mode: sharedState.mode,
              source: 'battery_guard'
            });
            broadcast({
              type: 'tutor_reply',
              text: tiredText,
              emotion: 'idle',
              mode: sharedState.mode,
              lowBattery: true,
              strict: false,
              nodeId: sharedState.nodeId,
              latencyMs: 0
            });
          } else if (sharedState.battery > 15 && sharedState.lowBatteryAlerted) {
            sharedState.lowBatteryAlerted = false;
          }
          break;
        }

        case 'pomodoro': {
          const action = msg.action || 'toggle';
          if (action === 'start') {
            // Mode FOCUS complet adapté à l'âge & aux objectifs de l'enfant actif
            if (sharedState.breathing.active) {
              sharedState.breathing = { active: false, durationSeconds: 60, startedAt: null };
              broadcast({ type: 'breathing', breathing: sharedState.breathing });
            }
            if (sharedState.boss.active) {
              sharedState.boss.active = false;
              broadcast({ type: 'boss_state', boss: sharedState.boss });
            }
            if (sharedState.raid.active) {
              sharedState.raid.active = false;
              sharedState.raid.startedAt = null;
              broadcast({ type: 'raid_state', raid: getLiveRaid() });
            }

            const startingFresh = !sharedState.pomodoro.active;
            if (startingFresh) {
              const plan = computeFocusPlan(getUserMemory(db, sharedState.profileId));
              recordActivityEvent(db, {
                profileId: sharedState.profileId,
                eventType: 'focus_start',
                meta: { workMinutes: plan.workMinutes, totalCycles: plan.totalCycles }
              });
              sharedState.pomodoro = {
                active: true,
                running: true,
                phase: 'work',
                cycle: 1,
                totalCycles: plan.totalCycles,
                workMinutes: plan.workMinutes,
                breakMinutes: plan.breakMinutes,
                profileTag: plan.profileTag,
                totalSeconds: plan.workMinutes * 60,
                remainingSeconds: plan.workMinutes * 60,
                updatedAt: Date.now()
              };
              if (sharedState.mode === 'libre') {
                sharedState.mode = 'quiz';
                syncFreeChatSessionForMode('quiz');
                broadcast({ type: 'state_sync', mode: sharedState.mode, emotion: 'idle' });
              }
              broadcast({
                type: 'tutor_reply',
                text: `Session Focus adaptée lancée (${plan.workMinutes} min de travail, ${plan.breakMinutes} min de pause, ${plan.totalCycles} cycles) ! Tu peux me poser tes questions de cours ou réviser pendant le bloc 1 sur ${plan.totalCycles}.`,
                emotion: 'happy',
                mode: sharedState.mode,
                latencyMs: 0
              });
            } else {
              sharedState.pomodoro.running = true;
              if (Number.isFinite(msg.remainingSeconds)) {
                sharedState.pomodoro.remainingSeconds = Math.max(0, Math.trunc(msg.remainingSeconds));
              }
              sharedState.pomodoro.updatedAt = Date.now();
            }
            broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, source: clientId });
          } else if (action === 'next_phase') {
            if (!sharedState.pomodoro.active) break;

            if (sharedState.pomodoro.phase === 'work') {
              if (sharedState.pomodoro.cycle >= sharedState.pomodoro.totalCycles) {
                // Fin complète de la session Focus -> félicitations + passage automatique en mode LIBRE !
                recordActivityEvent(db, {
                  profileId: sharedState.profileId,
                  eventType: 'focus_complete',
                  meta: { cycles: sharedState.pomodoro.totalCycles }
                });
                const plan = computeFocusPlan(getUserMemory(db, sharedState.profileId));
                sharedState.pomodoro = {
                  active: false,
                  running: false,
                  phase: 'work',
                  cycle: 1,
                  totalCycles: plan.totalCycles,
                  workMinutes: plan.workMinutes,
                  breakMinutes: plan.breakMinutes,
                  profileTag: plan.profileTag,
                  totalSeconds: plan.workMinutes * 60,
                  remainingSeconds: plan.workMinutes * 60,
                  updatedAt: Date.now()
                };
                sharedState.mode = 'libre';
                syncFreeChatSessionForMode('libre');
                sharedState.emotion = 'happy';
                broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, completed: true });
                broadcast({ type: 'state_sync', mode: 'libre', emotion: 'happy' });
                broadcast({
                  type: 'tutor_reply',
                  text: "Bravo, ta session Focus complète est terminée ! Tu as assuré, je passe en mode Discussion libre pour te détendre !",
                  emotion: 'happy',
                  mode: 'libre',
                  latencyMs: 0
                });
              } else {
                // Transition Travail -> Pause Pomodoro intégrée (commence par 60 s de respiration guidée)
                sharedState.pomodoro.phase = 'break';
                sharedState.pomodoro.running = true;
                sharedState.pomodoro.totalSeconds = sharedState.pomodoro.breakMinutes * 60;
                sharedState.pomodoro.remainingSeconds = sharedState.pomodoro.breakMinutes * 60;
                sharedState.pomodoro.updatedAt = Date.now();

                sharedState.breathing = { active: true, durationSeconds: 60, startedAt: Date.now() };
                sharedState.emotion = 'happy';

                broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro });
                broadcast({ type: 'breathing', breathing: sharedState.breathing });
                broadcast({
                  type: 'tutor_reply',
                  text: `Super travail ! Bloc ${sharedState.pomodoro.cycle} terminé : c'est l'heure de ta pause de ${sharedState.pomodoro.breakMinutes} minutes. On commence par 60 secondes de respiration calme !`,
                  emotion: 'happy',
                  mode: sharedState.mode,
                  latencyMs: 0
                });
              }
            } else if (sharedState.pomodoro.phase === 'break') {
              // Fin de pause -> attend le retour de l'enfant ("c'est parti" ou tap écran) avant de lancer le chrono !
              sharedState.breathing = { active: false, durationSeconds: 60, startedAt: null };
              sharedState.pomodoro.phase = 'waiting_resume';
              sharedState.pomodoro.cycle += 1;
              sharedState.pomodoro.running = false;
              sharedState.pomodoro.totalSeconds = sharedState.pomodoro.workMinutes * 60;
              sharedState.pomodoro.remainingSeconds = sharedState.pomodoro.workMinutes * 60;
              sharedState.pomodoro.updatedAt = Date.now();
              sharedState.emotion = 'surprised';

              broadcast({ type: 'breathing', breathing: sharedState.breathing });
              broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro });
              broadcast({
                type: 'tutor_reply',
                text: `Pause terminée, on reprend ! Dis-moi « c'est parti » ou touche mon écran quand tu es prêt pour le bloc ${sharedState.pomodoro.cycle} sur ${sharedState.pomodoro.totalCycles} !`,
                emotion: 'surprised',
                mode: sharedState.mode,
                latencyMs: 0
              });
            } else if (sharedState.pomodoro.phase === 'waiting_resume') {
              // Confirmation explicite de reprise (bouton Phase suiv. ou Focus)
              sharedState.pomodoro.phase = 'work';
              sharedState.pomodoro.running = true;
              sharedState.pomodoro.totalSeconds = sharedState.pomodoro.workMinutes * 60;
              sharedState.pomodoro.remainingSeconds = sharedState.pomodoro.workMinutes * 60;
              sharedState.pomodoro.updatedAt = Date.now();
              sharedState.emotion = 'happy';

              broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro });
              broadcast({
                type: 'tutor_reply',
                text: `C'est parti pour le bloc ${sharedState.pomodoro.cycle} sur ${sharedState.pomodoro.totalCycles} (${sharedState.pomodoro.workMinutes} min) ! Je suis là si tu as besoin.`,
                emotion: 'happy',
                mode: sharedState.mode,
                latencyMs: 0
              });
            }
          } else if (action === 'resume_confirm') {
            if (sharedState.pomodoro.active && sharedState.pomodoro.phase === 'waiting_resume') {
              sharedState.pomodoro.phase = 'work';
              sharedState.pomodoro.running = true;
              sharedState.pomodoro.totalSeconds = sharedState.pomodoro.workMinutes * 60;
              sharedState.pomodoro.remainingSeconds = sharedState.pomodoro.workMinutes * 60;
              sharedState.pomodoro.updatedAt = Date.now();
              sharedState.emotion = 'happy';

              broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, source: clientId });
              broadcast({
                type: 'tutor_reply',
                text: `Top, tu es de retour ! C'est parti pour le bloc ${sharedState.pomodoro.cycle} sur ${sharedState.pomodoro.totalCycles} (${sharedState.pomodoro.workMinutes} min) !`,
                emotion: 'happy',
                mode: sharedState.mode,
                latencyMs: 0
              });
            }
          } else if (action === 'request_exit') {
            if (!sharedState.pomodoro.active) break;
            const live = getLivePomodoro();
            const minsLeft = Math.max(1, Math.ceil(live.remainingSeconds / 60));
            sharedState.pomodoro.running = false;
            sharedState.pomodoro.remainingSeconds = live.remainingSeconds;
            sharedState.pomodoro.updatedAt = Date.now();
            sharedState.pendingFocusExit = {
              requestedAt: Date.now(),
              targetMode: msg.targetMode || 'libre',
              cycle: sharedState.pomodoro.cycle,
              totalCycles: sharedState.pomodoro.totalCycles,
              remainingSeconds: live.remainingSeconds
            };
            sharedState.emotion = 'thinking';

            const askText = `Attends ! Ta session Focus n'est pas terminée (bloc ${sharedState.pomodoro.cycle}/${sharedState.pomodoro.totalCycles}, il reste ${minsLeft} min). Tu es sûr de vouloir l'arrêter maintenant ? Dis-moi pourquoi, ou dis « non, je continue » !`;
            broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro });
            broadcast({ type: 'state_sync', emotion: 'thinking', mode: sharedState.mode });
            broadcast({
              type: 'tutor_reply',
              text: askText,
              emotion: 'thinking',
              mode: sharedState.mode,
              latencyMs: 0
            });
          } else if (action === 'pause') {
            const live = getLivePomodoro();
            sharedState.pomodoro.running = false;
            sharedState.pomodoro.remainingSeconds = Number.isFinite(msg.remainingSeconds)
              ? Math.max(0, Math.trunc(msg.remainingSeconds))
              : live.remainingSeconds;
            sharedState.pomodoro.updatedAt = Date.now();
            broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, source: clientId });
          } else if (action === 'reset' || action === 'stop') {
            sharedState.pendingFocusExit = null;
            const plan = computeFocusPlan(getUserMemory(db, sharedState.profileId));
            sharedState.pomodoro = {
              active: false,
              running: false,
              phase: 'work',
              cycle: 1,
              totalCycles: plan.totalCycles,
              workMinutes: plan.workMinutes,
              breakMinutes: plan.breakMinutes,
              profileTag: plan.profileTag,
              totalSeconds: plan.workMinutes * 60,
              remainingSeconds: plan.workMinutes * 60,
              updatedAt: Date.now()
            };
            broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, source: clientId });
          }
          break;
        }

        case 'breathing': {
          const active = msg.action === 'start' || Boolean(msg.active);
          if (active) {
            recordActivityEvent(db, {
              profileId: sharedState.profileId,
              eventType: 'pause_breathing',
              meta: { source: clientId }
            });
          }
          if (active && sharedState.pomodoro.running) {
            // PAUSE met proprement Focus en pause (pas de superposition d'anneaux)
            const live = getLivePomodoro();
            sharedState.pomodoro.running = false;
            sharedState.pomodoro.remainingSeconds = live.remainingSeconds;
            sharedState.pomodoro.updatedAt = Date.now();
            broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro });
          }
          sharedState.breathing = {
            active,
            durationSeconds: 60,
            startedAt: active ? Date.now() : null
          };
          broadcast({ type: 'breathing', breathing: sharedState.breathing, source: clientId });
          break;
        }

        // --- MODE ROUGE #1 : BOSS FINAL (score_maitrise 2 -> 3) ---
        case 'boss_start': {
          let targetNode = msg.nodeId ? getNodeById(db, msg.nodeId) : null;
          if (!targetNode || targetNode.score_maitrise !== 2 || targetNode.profile_id !== sharedState.profileId) {
            targetNode = getBossEligibleNodes(db, sharedState.profileId)[0] || null;
          }
          if (!targetNode) {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: 'NO_BOSS_NODE',
                message:
                  'Aucun nœud au niveau 2/3 pour le Boss Final. Faites monter une notion à 2/3 (ou utilisez le bouton + score sur une carte).'
              })
            );
            break;
          }

          sharedState.raid.active = false;
          sharedState.raid.startedAt = null;
          sharedState.raidOfferPending = false;
          sharedState.bossOfferPendingNodeId = null;
          sharedState.mode = 'quiz';
          syncFreeChatSessionForMode('quiz');
          sharedState.nodeId = targetNode.id;
          sharedState.emotion = 'serious';
          sharedState.boss = {
            active: true,
            nodeId: targetNode.id,
            nodeTitle: targetNode.titre,
            streak: 0,
            userScore: 0,
            bossScore: 0,
            required: 3,
            winner: null,
            timerSeconds: BOSS_QUESTION_SECONDS,
            questionStartedAt: Date.now()
          };

          const hype = pickBossHypeIntro();
          broadcast({
            type: 'state_sync',
            mode: 'quiz',
            emotion: 'serious',
            nodeId: targetNode.id
          });
          broadcast({
            type: 'boss_state',
            boss: sharedState.boss,
            emotion: 'serious',
            nodeId: targetNode.id
          });

          // Génère immédiatement une VRAIE 1re question précise sur la fiche active (avec historique vierge)
          try {
            await handleTutorTurn({
              db,
              provider,
              message: `L'élève vient de lancer le Boss Final sur la fiche "${targetNode.titre}". Ne répète PAS d'intro ni "Mode rouge activé" (déjà dit) : pose directement ta première question courte (1 phrase), claire et concrète sur cette notion (question 1/3) avec une petite vanne taquine, sans indice et sans spoiler.`,
              mode: 'quiz',
              nodeId: targetNode.id,
              profileId: sharedState.profileId,
              history: [],
              maxRequests,
              strict: true,
              pomodoro: getLivePomodoro(),
              boss: null,
              raid: { active: false },
              onReply(reply) {
                const combinedText = `${hype} ${reply.text}`;
                sharedState.boss.questionStartedAt = Date.now();
                pushHistory('assistant', combinedText);
                broadcast({
                  type: 'tutor_reply',
                  text: combinedText,
                  emotion: 'serious',
                  mode: 'quiz',
                  strict: true,
                  strictReason: 'boss_final',
                  boss: sharedState.boss,
                  nodeId: targetNode.id,
                  nodeTitle: targetNode.titre,
                  latencyMs: reply.latencyMs,
                  provider: reply.provider
                });
              }
            });
          } catch {
            broadcast({
              type: 'tutor_reply',
              text: `${hype} Boss Final sur "${targetNode.titre}" (1/3) : explique-moi avec tes mots en quoi consiste cette notion !`,
              emotion: 'serious',
              mode: 'quiz',
              strict: true,
              strictReason: 'boss_final',
              boss: sharedState.boss,
              nodeId: targetNode.id,
              nodeTitle: targetNode.titre,
              latencyMs: 0
            });
          }
          break;
        }

        case 'boss_stop': {
          sharedState.boss = {
            active: false,
            nodeId: null,
            streak: 0,
            userScore: 0,
            bossScore: 0,
            required: 3,
            winner: null,
            timerSeconds: BOSS_QUESTION_SECONDS,
            questionStartedAt: null
          };
          sharedState.emotion = sharedState.strict ? 'serious' : 'idle';
          broadcast({ type: 'boss_state', boss: sharedState.boss, emotion: sharedState.emotion });
          break;
        }

        case 'boss_timeout': {
          if (!sharedState.boss.active) break;
          // Timeout = +1 point pour le Boss ! Garde la fiche en attente pour "recommence".
          const failedNodeId = sharedState.boss.nodeId;
          const prevUser = Number(sharedState.boss.userScore || 0);
          const nextBossPts = Number(sharedState.boss.bossScore || 0) + 1;
          const req = Number(sharedState.boss.required || 3);
          const bossWon = nextBossPts >= req;
          if (bossWon) {
            persistChallengeRecord({
              challengeType: 'boss_final',
              topic: sharedState.boss.nodeTitle || getNodeById(db, failedNodeId)?.titre || 'Boss Final',
              userScore: prevUser,
              bossScore: nextBossPts,
              targetScore: req,
              winner: 'boss',
              startedAt: sharedState.boss.questionStartedAt
            });
          }
          sharedState.bossOfferPendingNodeId = failedNodeId;
          sharedState.boss = {
            active: false,
            nodeId: null,
            streak: prevUser,
            userScore: prevUser,
            bossScore: nextBossPts,
            required: req,
            winner: bossWon ? 'boss' : null,
            timerSeconds: BOSS_QUESTION_SECONDS,
            questionStartedAt: null
          };
          sharedState.emotion = 'serious';
          broadcast({
            type: 'boss_state',
            boss: sharedState.boss,
            emotion: 'serious',
            nodeId: failedNodeId
          });
          broadcast({
            type: 'tutor_reply',
            text: bossWon
              ? `Temps écoulé (${BOSS_QUESTION_SECONDS}s) ! Le Boss remporte le duel ${nextBossPts} à ${prevUser} ! Dis « recommence » pour prendre ta revanche !`
              : `Temps écoulé (${BOSS_QUESTION_SECONDS}s) ! Point pour le Boss (score ${prevUser} à ${nextBossPts}). Dis « recommence » quand tu es prêt à retenter le duel !`,
            emotion: 'serious',
            strict: true,
            strictReason: 'boss_final',
            boss: sharedState.boss,
            nodeId: failedNodeId,
            latencyMs: 0
          });
          break;
        }

        // --- MODE ROUGE #4 : MODE DÉFI — MATCH EN 5 POINTS AVEC CHOIX DE MATIÈRE ---
        case 'raid_timeout': {
          if (!sharedState.raid.active || sharedState.raid.phase !== 'playing') break;
          const u = Number(sharedState.raid.userScore || 0);
          const b = Number(sharedState.raid.bossScore || 0);
          const winner = u > b ? 'user' : b > u ? 'boss' : 'draw';
          const startedAt = sharedState.raid.startedAt;
          const topic = sharedState.raid.topic || sharedState.raid.customTopic || 'Mode Défi';
          const targetScore = Number(sharedState.raid.targetScore || 5);
          sharedState.raid.active = false;
          sharedState.raid.phase = 'idle';
          sharedState.raid.startedAt = null;
          sharedState.raid.winner = winner;
          sharedState.raidOfferPending = true;
          persistChallengeRecord({
            challengeType: 'raid_duel',
            topic,
            userScore: u,
            bossScore: b,
            targetScore,
            winner,
            startedAt
          });
          const finalEmotion = winner === 'user' ? 'happy' : winner === 'draw' ? 'surprised' : 'serious';
          sharedState.emotion = finalEmotion;
          const endLive = getLiveRaid();
          broadcast({ type: 'raid_state', raid: endLive, completed: true, emotion: finalEmotion });
          const verdict =
            winner === 'user'
              ? `Temps écoulé ! Victoire ${u} à ${b} contre le Boss, bravo champion !`
              : winner === 'boss'
                ? `Temps écoulé ! Le Boss gagne ${b} à ${u} ! Dis « recommence » pour prendre ta revanche !`
                : `Temps écoulé ! Égalité ${u} à ${b} ! Dis « recommence » pour la belle !`;
          broadcast({
            type: 'tutor_reply',
            text: verdict,
            emotion: finalEmotion,
            mode: 'quiz',
            strict: winner === 'boss',
            strictReason: 'raid_weak',
            raid: endLive,
            nodeId: sharedState.nodeId,
            nodeTitle: topic,
            latencyMs: 0
          });
          break;
        }

        case 'raid': {
          const action = msg.action || 'start';
          if (action === 'stop') {
            sharedState.raid = {
              active: false,
              phase: 'idle',
              durationSeconds: RAID_DURATION_SECONDS,
              startedAt: null,
              userScore: 0,
              bossScore: 0,
              round: 0,
              targetScore: 5,
              winner: null,
              topic: '',
              customTopic: '',
              topicNodeIds: [],
              choices: [],
              visitedNodeIds: []
            };
            sharedState.raidOfferPending = false;
            sharedState.emotion = sharedState.strict ? 'serious' : 'idle';
            broadcast({ type: 'raid_state', raid: getLiveRaid(), emotion: sharedState.emotion });
            break;
          }

          const choices = buildRaidTopicChoices(sharedState.profileId);
          const mem = getUserMemory(db, sharedState.profileId);
          const childName = mem?.nom && mem.nom !== 'Étudiant' ? ` ${mem.nom}` : '';

          sharedState.boss.active = false;
          sharedState.bossOfferPendingNodeId = null;
          sharedState.raidOfferPending = false;
          sharedState.mode = 'quiz';
          syncFreeChatSessionForMode('quiz');
          sharedState.emotion = 'serious';
          sharedState.raid = {
            active: true,
            phase: 'choose_topic',
            durationSeconds: RAID_DURATION_SECONDS,
            startedAt: null,
            userScore: 0,
            bossScore: 0,
            round: 0,
            targetScore: 5,
            winner: null,
            topic: '',
            customTopic: '',
            topicNodeIds: [],
            choices,
            visitedNodeIds: []
          };

          const live = getLiveRaid();
          broadcast({
            type: 'state_sync',
            mode: 'quiz',
            emotion: 'serious',
            nodeId: sharedState.nodeId
          });
          broadcast({
            type: 'raid_state',
            raid: live,
            emotion: 'serious',
            nodeId: sharedState.nodeId
          });

          const askTopicText =
            `Mode Défi en 5 points activé${childName} ! Le premier à 5 points gagne le match ! ` +
            `Choisis ta matière : 1) « ${choices[0].label} », ou 2) « ${choices[1].label} » — tu peux aussi me donner n'importe quelle autre matière !`;
          pushHistory('assistant', askTopicText);
          broadcast({
            type: 'tutor_reply',
            text: askTopicText,
            emotion: 'serious',
            mode: 'quiz',
            strict: true,
            strictReason: 'raid_weak',
            raid: live,
            nodeId: sharedState.nodeId,
            nodeTitle: 'Choix de matière',
            latencyMs: 0
          });
          break;
        }

        case 'user_message': {
          const text = String(msg.text || '').trim();
          if (!text) return;

          // Commande vocale/texte d'arrêt d'urgence : coupe immédiatement Boss, Raid, Respiration ou Strict
          if (STOP_COMMAND_RE.test(text)) {
            sharedState.boss = {
              active: false,
              nodeId: null,
              streak: 0,
              userScore: 0,
              bossScore: 0,
              required: 3,
              winner: null,
              timerSeconds: BOSS_QUESTION_SECONDS,
              questionStartedAt: null
            };
            sharedState.raid = {
              active: false,
              phase: 'idle',
              durationSeconds: RAID_DURATION_SECONDS,
              startedAt: null,
              userScore: 0,
              bossScore: 0,
              round: 0,
              targetScore: 5,
              winner: null,
              topic: '',
              customTopic: '',
              topicNodeIds: [],
              choices: [],
              visitedNodeIds: []
            };
            sharedState.bossOfferPendingNodeId = null;
            sharedState.raidOfferPending = false;
            sharedState.breathing = { active: false, durationSeconds: 60, startedAt: null };
            sharedState.strict = false;
            sharedState.emotion = 'idle';

            broadcast({ type: 'user_echo', text, mode: sharedState.mode, source: clientId });
            broadcast({ type: 'boss_state', boss: sharedState.boss, emotion: 'idle' });
            broadcast({ type: 'raid_state', raid: getLiveRaid(), emotion: 'idle' });
            broadcast({ type: 'breathing', breathing: sharedState.breathing });
            broadcast({ type: 'state_sync', emotion: 'idle', strict: false });
            broadcast({
              type: 'tutor_reply',
              text: "D'accord, j'arrête tout ! On reprend tranquillement quand tu veux.",
              emotion: 'idle',
              mode: sharedState.mode,
              strict: false,
              nodeId: sharedState.nodeId,
              latencyMs: 0
            });
            break;
          }

          // Réponse à la demande d'arrêt anticipé du mode Focus (confirmation + raison tracée aux parents)
          if (sharedState.pendingFocusExit && sharedState.pomodoro.active) {
            const pending = sharedState.pendingFocusExit;
            sharedState.pendingFocusExit = null;

            if (KEEP_FOCUS_RE.test(text)) {
              // L'enfant choisit finalement de continuer sa session Focus !
              sharedState.pomodoro.running = true;
              sharedState.pomodoro.updatedAt = Date.now();
              sharedState.emotion = 'happy';

              broadcast({ type: 'user_echo', text, mode: sharedState.mode, source: clientId });
              broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, source: clientId });
              broadcast({
                type: 'tutor_reply',
                text: `Super décision ! On continue le bloc ${sharedState.pomodoro.cycle}/${sharedState.pomodoro.totalCycles} ensemble, tu gères !`,
                emotion: 'happy',
                mode: sharedState.mode,
                latencyMs: 0
              });
              break;
            }

            // L'enfant confirme l'arrêt anticipé : on trace sa raison dans les alertes parents et on passe en mode Libre
            const activePid = sharedState.profileId || 'default';
            const profile = getProfileById(db, activePid);
            const speakerName = profile?.memory?.nom || profile?.name || 'Enfant';
            const minsLeft = Math.max(1, Math.ceil((pending.remainingSeconds || 0) / 60));
            const replyText =
              "D'accord, j'arrête ta session Focus et je note ta raison pour le suivi. On passe en mode Discussion libre !";

            const alert = recordParentAlert(db, {
              profileId: activePid,
              speakerName,
              category: 'focus_abandoned',
              severity: 'low',
              excerpt: `Session Focus arrêtée avant la fin (bloc ${pending.cycle}/${pending.totalCycles}, ~${minsLeft} min restantes). Raison : « ${text} »`,
              assistantReply: replyText
            });
            recordActivityEvent(db, {
              profileId: activePid,
              eventType: 'focus_abandoned',
              meta: { cycle: pending.cycle, minsLeft }
            });

            appendChatHistory(db, {
              profileId: activePid,
              role: 'user',
              content: `[Arrêt Focus] ${text}`,
              mode: sharedState.mode
            });
            appendChatHistory(db, {
              profileId: activePid,
              role: 'assistant',
              content: replyText,
              mode: 'libre'
            });

            const plan = computeFocusPlan(getUserMemory(db, activePid));
            sharedState.pomodoro = {
              active: false,
              running: false,
              phase: 'work',
              cycle: 1,
              totalCycles: plan.totalCycles,
              workMinutes: plan.workMinutes,
              breakMinutes: plan.breakMinutes,
              profileTag: plan.profileTag,
              totalSeconds: plan.workMinutes * 60,
              remainingSeconds: plan.workMinutes * 60,
              updatedAt: Date.now()
            };
            sharedState.mode = pending.targetMode || 'libre';
            syncFreeChatSessionForMode(sharedState.mode);
            sharedState.emotion = 'idle';

            broadcast({ type: 'user_echo', text, mode: sharedState.mode, source: clientId });
            broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro });
            broadcast({ type: 'state_sync', mode: sharedState.mode, emotion: 'idle' });
            if (alert) {
              broadcast({
                type: 'parent_alert',
                alert,
                unreadAlerts: countUnreadAlerts(db)
              });
            }
            broadcast({
              type: 'tutor_reply',
              text: replyText,
              emotion: 'idle',
              mode: sharedState.mode,
              latencyMs: 0
            });
            break;
          }

          // Si le bloc Focus suivant attend le retour de l'enfant ("c'est parti", "oui", "je suis là", "on reprend"...)
          if (
            sharedState.pomodoro.active &&
            sharedState.pomodoro.phase === 'waiting_resume' &&
            AFFIRMATIVE_RE.test(text)
          ) {
            sharedState.pomodoro.phase = 'work';
            sharedState.pomodoro.running = true;
            sharedState.pomodoro.totalSeconds = sharedState.pomodoro.workMinutes * 60;
            sharedState.pomodoro.remainingSeconds = sharedState.pomodoro.workMinutes * 60;
            sharedState.pomodoro.updatedAt = Date.now();
            sharedState.emotion = 'happy';

            broadcast({ type: 'user_echo', text, mode: sharedState.mode, source: clientId });
            broadcast({ type: 'pomodoro', pomodoro: sharedState.pomodoro, source: clientId });
            broadcast({
              type: 'tutor_reply',
              text: `Génial, tu es de retour ! C'est reparti pour le bloc ${sharedState.pomodoro.cycle} sur ${sharedState.pomodoro.totalCycles} (${sharedState.pomodoro.workMinutes} min) !`,
              emotion: 'happy',
              mode: sharedState.mode,
              latencyMs: 0
            });
            break;
          }

          // Verrou anti-rafale / gestion multi-voix simultanées (0 token LLM dépensé !)
          if (sharedState.isProcessingTurn) {
            const nowMs = Date.now();
            const isDifferentSpeakerBurst =
              text.toLowerCase() !== sharedState.lastProcessingMessage.toLowerCase() &&
              nowMs - sharedState.lastCrowdWarningAt > 6000;
            if (isDifferentSpeakerBurst) {
              sharedState.lastCrowdWarningAt = nowMs;
              sharedState.emotion = 'surprised';
              broadcast({
                type: 'tutor_reply',
                text: pickCrowdControlReply(),
                emotion: 'surprised',
                mode: sharedState.mode,
                strict: false,
                strictReason: 'crowd_concurrent_burst',
                crowdDetected: true,
                lowBattery: sharedState.battery <= 10,
                nodeId: sharedState.nodeId,
                latencyMs: 0
              });
            }
            break;
          }
          sharedState.isProcessingTurn = true;
          sharedState.lastProcessingMessage = text;

          let activeMode =
            sharedState.boss.active || sharedState.raid.active
              ? 'quiz'
              : normalizeMode(msg.mode || sharedState.mode);
          // Bascule vocale naturelle en Mode Histoire du soir quand l'enfant demande une histoire (hors défi/focus travail)
          if (
            !sharedState.boss.active &&
            !sharedState.raid.active &&
            !getLivePomodoro().running &&
            /\b(mode histoire|histoire du soir|raconte[- ]moi une histoire|une histoire pour dormir)\b/i.test(text)
          ) {
            activeMode = 'histoire';
          }
          const activeStrict = typeof msg.strict === 'boolean' ? msg.strict : sharedState.strict;
          let activeNodeId = msg.nodeId !== undefined ? msg.nodeId : sharedState.nodeId;

          // Transition fluide si l'enfant accepte la proposition de révision après 5 min en discussion libre
          if (activeMode === 'libre' && sharedState.freeChatSession.pendingOfferActive) {
            const suggestedNodeId = sharedState.freeChatSession.pendingOfferNodeId;
            sharedState.freeChatSession.pendingOfferActive = false;
            sharedState.freeChatSession.pendingOfferNodeId = null;
            if (AFFIRMATIVE_RE.test(text)) {
              activeMode = 'quiz';
              if (suggestedNodeId) {
                activeNodeId = suggestedNodeId;
              }
              resetFreeChatSession(false);
            }
          }
          syncFreeChatSessionForMode(activeMode);

          // Phase de choix de matière avant de démarrer le Match en 5 points (0 point compté !)
          if (sharedState.raid.active && sharedState.raid.phase === 'choose_topic') {
            const chosen = resolveRaidTopicChoice(text, sharedState.raid.choices, sharedState.profileId);
            const isCourseChoice = chosen.kind === 'course' && chosen.nodeIds.length > 0;
            const firstNode = isCourseChoice
              ? listNodes(db, sharedState.profileId)
                  .filter((n) => chosen.nodeIds.includes(n.id))
                  .sort((a, b) => a.score_maitrise - b.score_maitrise)[0] || null
              : null;

            sharedState.raid.phase = 'playing';
            sharedState.raid.startedAt = Date.now();
            sharedState.raid.topic = chosen.label;
            sharedState.raid.customTopic = isCourseChoice ? '' : chosen.label;
            sharedState.raid.topicNodeIds = isCourseChoice ? chosen.nodeIds : [];
            sharedState.raid.visitedNodeIds = firstNode ? [firstNode.id] : [];
            if (firstNode) sharedState.nodeId = firstNode.id;

            const live = getLiveRaid();
            broadcast({ type: 'user_echo', text, mode: 'quiz', strict: true, nodeId: sharedState.nodeId, source: clientId });
            broadcast({ type: 'raid_state', raid: live, emotion: 'serious', nodeId: sharedState.nodeId });

            const matchIntro = `C'est parti pour un match en 5 points sur « ${chosen.label} » !`;
            try {
              await handleTutorTurn({
                db,
                provider,
                message: isCourseChoice
                  ? `L'élève vient de choisir la matière « ${chosen.label} » (fiche active : "${firstNode.titre}"). Ne répète pas les règles : appelle-le par son vrai prénom et pose directement ta première question courte, claire et constructive (avec « ? ») sur cette fiche !`
                  : `L'élève vient de choisir la matière libre « ${chosen.label} » pour un match en 5 points contre le Boss. Appelle-le par son vrai prénom et pose directement ta première question courte, claire et constructive (adaptée à son âge, avec « ? ») sur « ${chosen.label} » !`,
                mode: 'quiz',
                nodeId: firstNode ? firstNode.id : null,
                profileId: sharedState.profileId,
                history: [],
                maxRequests,
                strict: true,
                pomodoro: getLivePomodoro(),
                boss: null,
                raid: null,
                onReply(reply) {
                  const combinedText = `${matchIntro} ${reply.text}`;
                  pushHistory('user', text);
                  pushHistory('assistant', combinedText);
                  broadcast({
                    type: 'tutor_reply',
                    text: combinedText,
                    emotion: 'serious',
                    mode: 'quiz',
                    strict: true,
                    strictReason: 'raid_weak',
                    raid: live,
                    nodeId: firstNode ? firstNode.id : null,
                    nodeTitle: chosen.label,
                    latencyMs: reply.latencyMs,
                    provider: reply.provider
                  });
                }
              });
            } catch {
              broadcast({
                type: 'tutor_reply',
                text: `${matchIntro} Question 1 : qu'est-ce que tu sais déjà d'essentiel sur « ${chosen.label} » ?`,
                emotion: 'serious',
                mode: 'quiz',
                strict: true,
                strictReason: 'raid_weak',
                raid: live,
                nodeId: firstNode ? firstNode.id : null,
                nodeTitle: chosen.label,
                latencyMs: 0
              });
            } finally {
              sharedState.isProcessingTurn = false;
            }
            break;
          }

          // Relance vocale d'un Mode Défi (Match 5 points) quand l'élève dit "recommence" / "revanche"
          if (
            !sharedState.raid.active &&
            !sharedState.boss.active &&
            sharedState.raidOfferPending &&
            AFFIRMATIVE_RE.test(text)
          ) {
            sharedState.raidOfferPending = false;
            const choices = buildRaidTopicChoices(sharedState.profileId);
            const mem = getUserMemory(db, sharedState.profileId);
            const childName = mem?.nom && mem.nom !== 'Étudiant' ? ` ${mem.nom}` : '';
            sharedState.mode = 'quiz';
            syncFreeChatSessionForMode('quiz');
            sharedState.emotion = 'serious';
            sharedState.raid = {
              active: true,
              phase: 'choose_topic',
              durationSeconds: RAID_DURATION_SECONDS,
              startedAt: null,
              userScore: 0,
              bossScore: 0,
              round: 0,
              targetScore: 5,
              winner: null,
              topic: '',
              customTopic: '',
              topicNodeIds: [],
              choices,
              visitedNodeIds: []
            };
            const live = getLiveRaid();
            const askRevanche =
              `Revanche acceptée${childName} ! Match en 5 points, score remis à 0 partout ! ` +
              `Tu veux jouer sur : 1) « ${choices[0].label} », ou 2) « ${choices[1].label} » (ou une autre matière de ton choix) ?`;
            broadcast({ type: 'user_echo', text, mode: 'quiz', strict: true, nodeId: sharedState.nodeId, source: clientId });
            broadcast({ type: 'raid_state', raid: live, emotion: 'serious', nodeId: sharedState.nodeId });
            broadcast({
              type: 'tutor_reply',
              text: askRevanche,
              emotion: 'serious',
              mode: 'quiz',
              strict: true,
              strictReason: 'raid_weak',
              raid: live,
              nodeId: sharedState.nodeId,
              nodeTitle: 'Choix de matière',
              latencyMs: 0
            });
            sharedState.isProcessingTurn = false;
            break;
          }
          sharedState.raidOfferPending = false;

          // Activation vocale/texte du Boss Final (acceptation d'une proposition ou demande explicite)
          const rawNodeObj = activeNodeId ? getNodeById(db, activeNodeId) : null;
          const currentNodeObj = rawNodeObj && rawNodeObj.profile_id === sharedState.profileId ? rawNodeObj : null;
          const acceptedOffer =
            !sharedState.boss.active &&
            sharedState.bossOfferPendingNodeId &&
            AFFIRMATIVE_RE.test(text);
          const requestedBossVerbally =
            !sharedState.boss.active &&
            EXPLICIT_BOSS_RE.test(text) &&
            (currentNodeObj?.score_maitrise === 2 || getBossEligibleNodes(db, sharedState.profileId).length > 0);

          if (acceptedOffer || requestedBossVerbally) {
            const targetBossNode =
              (sharedState.bossOfferPendingNodeId && getNodeById(db, sharedState.bossOfferPendingNodeId)) ||
              (currentNodeObj?.score_maitrise === 2 ? currentNodeObj : getBossEligibleNodes(db, sharedState.profileId)[0]);

            if (targetBossNode && targetBossNode.score_maitrise === 2) {
              sharedState.bossOfferPendingNodeId = null;
              sharedState.raid.active = false;
              sharedState.raid.startedAt = null;
              sharedState.nodeId = targetBossNode.id;
              sharedState.emotion = 'serious';
              sharedState.boss = {
                active: true,
                nodeId: targetBossNode.id,
                nodeTitle: targetBossNode.titre,
                streak: 0,
                userScore: 0,
                bossScore: 0,
                required: 3,
                winner: null,
                timerSeconds: BOSS_QUESTION_SECONDS,
                questionStartedAt: Date.now()
              };

              const hype = pickBossHypeIntro();
              broadcast({
                type: 'user_echo',
                text,
                mode: activeMode,
                strict: true,
                nodeId: targetBossNode.id,
                source: clientId
              });
              broadcast({
                type: 'boss_state',
                boss: sharedState.boss,
                emotion: 'serious',
                nodeId: targetBossNode.id
              });

              // Demande à l'IA une première question Boss Final précise, précédée de la phrase d'ambiance
              try {
                await handleTutorTurn({
                  db,
                  provider,
                  message: `L'élève vient d'accepter le Boss Final sur "${targetBossNode.titre}". Pose uniquement ta première question exigeante (question 1/3), sans indice et sans spoiler.`,
                  mode: 'quiz',
                  nodeId: targetBossNode.id,
                  profileId: sharedState.profileId,
                  history: getProfileHistory(sharedState.profileId),
                  maxRequests,
                  strict: true,
                  pomodoro: getLivePomodoro(),
                  boss: null,
                  raid: { active: false },
                  onReply(reply) {
                    const combinedText = `${hype} ${reply.text}`;
                    sharedState.emotion = 'serious';
                    sharedState.boss.streak = 0;
                    sharedState.boss.questionStartedAt = Date.now();
                    pushHistory('user', text);
                    pushHistory('assistant', combinedText);

                    broadcast({
                      type: 'boss_state',
                      boss: sharedState.boss,
                      emotion: 'serious',
                      nodeId: targetBossNode.id
                    });
                    broadcast({
                      type: 'tutor_reply',
                      text: combinedText,
                      emotion: 'serious',
                      mode: 'quiz',
                      strict: true,
                      strictReason: 'boss_final',
                      boss: sharedState.boss,
                      nodeId: targetBossNode.id,
                      nodeTitle: targetBossNode.titre,
                      latencyMs: reply.latencyMs,
                      contextQueryMs: reply.contextQueryMs,
                      provider: reply.provider
                    });
                  },
                  onAsyncUpdate(asyncResult) {
                    broadcast({
                      type: 'graph_updated',
                      updatedNode: asyncResult.updatedNode,
                      usage: asyncResult.usage
                    });
                  }
                });
              } catch (err) {
                broadcast({
                  type: 'tutor_reply',
                  text: `${hype} Boss Final sur "${targetBossNode.titre}" (1/3) : explique le mécanisme exact en 10 secondes !`,
                  emotion: 'serious',
                  strict: true,
                  strictReason: 'boss_final',
                  boss: sharedState.boss,
                  nodeId: targetBossNode.id,
                  nodeTitle: targetBossNode.titre,
                  latencyMs: 0
                });
              } finally {
                sharedState.isProcessingTurn = false;
              }
              break;
            }
          }
          sharedState.bossOfferPendingNodeId = null;

          const livePomoNow = getLivePomodoro();
          const liveRaidNow = getLiveRaid();

          // En Mode Défi (Raid), on reste dans la matière choisie (ou matière libre customTopic)
          if (liveRaidNow.active && liveRaidNow.phase === 'playing') {
            if (liveRaidNow.customTopic) {
              activeNodeId = null;
            } else {
              const currentNode = activeNodeId ? getNodeById(db, activeNodeId) : null;
              const allowedSet =
                sharedState.raid.topicNodeIds?.length > 0 ? new Set(sharedState.raid.topicNodeIds) : null;
              if (
                !currentNode ||
                currentNode.profile_id !== sharedState.profileId ||
                (allowedSet && !allowedSet.has(currentNode.id))
              ) {
                const nextNode = pickNextRaidNode(sharedState.profileId, activeNodeId);
                if (nextNode) activeNodeId = nextNode.id;
              }
            }
          }

          sharedState.mode = activeMode;
          sharedState.strict = activeStrict;
          if (activeNodeId) sharedState.nodeId = activeNodeId;

          // Miroir immédiat : le compagnon réfléchit (ou reste sérieux si mode Rouge actif)
          sharedState.emotion =
            activeStrict || sharedState.boss.active || liveRaidNow.active ? 'serious' : 'thinking';
          broadcast({
            type: 'user_echo',
            text,
            mode: activeMode,
            strict: activeStrict,
            nodeId: sharedState.nodeId,
            source: clientId
          });
          broadcast({
            type: 'state_sync',
            emotion: sharedState.emotion,
            mode: activeMode,
            strict: activeStrict,
            nodeId: sharedState.nodeId
          });

          try {
            const activePid = msg.profileId && getProfileById(db, msg.profileId)
              ? msg.profileId
              : sharedState.profileId;
            sharedState.profileId = activePid;

            const freeChatNudge = computeFreeChatNudge(activeMode, activePid);

            await handleTutorTurn({
              db,
              provider,
              searchProvider,
              message: text,
              mode: activeMode,
              nodeId: activeNodeId,
              profileId: activePid,
              history: getProfileHistory(activePid),
              maxRequests,
              strict: activeStrict,
              pomodoro: livePomoNow,
              boss: sharedState.boss,
              raid: liveRaidNow,
              freeChatNudge,
              battery: sharedState.battery,
              // Règle de latence : broadcast immédiat de tutor_reply AVANT la persistance asynchrone
              onReply(reply) {
                sharedState.emotion = reply.emotion;
                if (reply.nodeId) sharedState.nodeId = reply.nodeId;

                if (reply.profileId && reply.profileId !== sharedState.profileId) {
                  sharedState.profileId = reply.profileId;
                  sharedState.nodeId = reply.nodeId || getNextNodeToReview(db, reply.profileId)?.id || null;
                  resetFreeChatSession();
                }
                if (reply.proactiveStudyNudge?.triggered) {
                  markFreeChatNudgeDelivered(reply.proactiveStudyNudge);
                }
                if (reply.switchedProfile) {
                  broadcast({
                    type: 'profile_changed',
                    profileId: reply.switchedProfile.id,
                    nodeId: sharedState.nodeId,
                    profile: reply.switchedProfile,
                    profiles: listProfiles(db),
                    memory: reply.switchedProfile.memory,
                    autoSwitched: true
                  });
                }
                if (reply.parentAlert) {
                  broadcast({
                    type: 'parent_alert',
                    alert: reply.parentAlert,
                    unreadAlerts: countUnreadAlerts(db)
                  });
                }

                pushHistory('user', text, reply.profileId || activePid);
                pushHistory('assistant', reply.text, reply.profileId || activePid);

                if (reply.boss) {
                  const prevStartedAt = sharedState.boss.questionStartedAt;
                  sharedState.boss = {
                    ...sharedState.boss,
                    ...reply.boss,
                    questionStartedAt: reply.boss.active ? Date.now() : null
                  };
                  if (!reply.boss.active && reply.boss.winner) {
                    persistChallengeRecord({
                      challengeType: 'boss_final',
                      topic: reply.nodeTitle || sharedState.boss.nodeTitle || 'Boss Final',
                      userScore: Number(reply.boss.userScore ?? reply.boss.streak ?? 0),
                      bossScore: Number(reply.boss.bossScore ?? 0),
                      targetScore: Number(reply.boss.required ?? 3),
                      winner: reply.boss.winner,
                      startedAt: prevStartedAt
                    });
                    if (reply.boss.winner === 'boss') {
                      sharedState.bossOfferPendingNodeId = reply.boss.nodeId || sharedState.nodeId;
                    }
                  }
                  broadcast({
                    type: 'boss_state',
                    boss: sharedState.boss,
                    emotion: reply.emotion,
                    nodeId: reply.nodeId
                  });
                } else if (
                  !sharedState.boss.active &&
                  reply.nodeId &&
                  EXPLICIT_BOSS_RE.test(reply.text) &&
                  getNodeById(db, reply.nodeId)?.score_maitrise === 2
                ) {
                  sharedState.bossOfferPendingNodeId = reply.nodeId;
                }

                let liveRaidPayload = null;
                if (reply.raid) {
                  const raidStartedAt = sharedState.raid.startedAt;
                  const raidTopic = sharedState.raid.topic || sharedState.raid.customTopic || reply.nodeTitle || 'Mode Défi';
                  sharedState.raid = {
                    ...sharedState.raid,
                    active: Boolean(reply.raid.active),
                    phase: reply.raid.active ? 'playing' : 'idle',
                    userScore: Number(reply.raid.userScore ?? sharedState.raid.userScore ?? 0),
                    bossScore: Number(reply.raid.bossScore ?? sharedState.raid.bossScore ?? 0),
                    round: Number(reply.raid.round ?? sharedState.raid.round ?? 0),
                    targetScore: Number(reply.raid.targetScore ?? sharedState.raid.targetScore ?? 5),
                    winner: reply.raid.winner || null,
                    startedAt: reply.raid.active ? sharedState.raid.startedAt : null
                  };
                  if (!reply.raid.active) {
                    sharedState.raidOfferPending = true;
                    persistChallengeRecord({
                      challengeType: 'raid_duel',
                      topic: raidTopic,
                      userScore: sharedState.raid.userScore,
                      bossScore: sharedState.raid.bossScore,
                      targetScore: sharedState.raid.targetScore,
                      winner: sharedState.raid.winner || 'draw',
                      startedAt: raidStartedAt
                    });
                  } else if (reply.raid.pointFor && !sharedState.raid.customTopic) {
                    const nextNode = pickNextRaidNode(sharedState.profileId, reply.nodeId || sharedState.nodeId);
                    if (nextNode && nextNode.id !== sharedState.nodeId) {
                      sharedState.nodeId = nextNode.id;
                      if (!sharedState.raid.visitedNodeIds.includes(nextNode.id)) {
                        sharedState.raid.visitedNodeIds.push(nextNode.id);
                      }
                    }
                  }
                  liveRaidPayload = getLiveRaid();
                  broadcast({
                    type: 'raid_state',
                    raid: liveRaidPayload,
                    completed: !reply.raid.active,
                    emotion: reply.emotion,
                    nodeId: sharedState.nodeId
                  });
                }

                broadcast({
                  type: 'tutor_reply',
                  text: reply.text,
                  emotion: reply.emotion,
                  mode: reply.mode,
                  strict: reply.strict,
                  strictReason: reply.strictReason,
                  crowdDetected: Boolean(reply.crowdDetected),
                  sleepMode: Boolean(reply.sleepMode),
                  lowBattery: Boolean(reply.lowBattery),
                  profileId: reply.profileId,
                  speakerName: reply.speakerName,
                  boss: reply.boss,
                  raid: liveRaidPayload,
                  nodeId: reply.nodeId,
                  nodeTitle: reply.nodeTitle,
                  proactiveStudyNudge: reply.proactiveStudyNudge,
                  webSearchUsed: reply.webSearchUsed,
                  webSearchMs: reply.webSearchMs,
                  sources: reply.sources,
                  language: reply.language,
                  languageLesson: reply.languageLesson || null,
                  ttsSpeed: reply.ttsSpeed ?? null,
                  latencyMs: reply.latencyMs,
                  contextQueryMs: reply.contextQueryMs,
                  provider: reply.provider
                });
              },
              // Tâche de fond asynchrone terminée : synchronise scores, mémoire, alertes & quota côté dashboard
              onAsyncUpdate(asyncResult) {
                if (sharedState.raid.active && asyncResult.updatedNode?.score_maitrise >= 2) {
                  const nextWeak = pickNextRaidNode(sharedState.profileId, asyncResult.updatedNode.id);
                  if (nextWeak) {
                    sharedState.nodeId = nextWeak.id;
                    broadcast({
                      type: 'state_sync',
                      nodeId: sharedState.nodeId,
                      emotion: 'serious'
                    });
                  }
                }

                if (asyncResult.memoryChanged) {
                  broadcast({
                    type: 'memory_updated',
                    profileId: asyncResult.profileId,
                    memory: asyncResult.memory,
                    profiles: listProfiles(db)
                  });
                }

                if (asyncResult.parentAlert) {
                  broadcast({
                    type: 'parent_alert',
                    alert: asyncResult.parentAlert,
                    unreadAlerts: countUnreadAlerts(db)
                  });
                }

                broadcast({
                  type: 'graph_updated',
                  updatedNode: asyncResult.updatedNode,
                  masteryDelta: asyncResult.masteryDelta,
                  usage: asyncResult.usage
                });
              }
            });
          } catch (err) {
            sharedState.emotion = 'idle';
            const errorMsg =
              err.code === 'DAILY_QUOTA_EXCEEDED'
                ? err.message
                : `Erreur du tuteur IA : ${err.message}`;
            broadcast({
              type: 'error',
              code: err.code || 'TUTOR_ERROR',
              message: errorMsg
            });
            broadcast({ type: 'state_sync', emotion: 'idle' });
          } finally {
            sharedState.isProcessingTurn = false;
          }
          break;
        }

        default: {
          ws.send(JSON.stringify({ type: 'error', message: `Type de message inconnu : ${msg.type}` }));
        }
      }
    });

    ws.on('close', () => {
      if (ws.audioSession) {
        provider.closeAudioStreamSession(ws.audioSession);
        ws.audioSession = null;
      }
    });
  });

  // ===========================================================================
  // ROUTES HTTP REST (Dashboard, Graphe, Ingestion de cours & PJ, Quota)
  // ===========================================================================
  const quotaMiddleware = createUsageQuotaMiddleware(db, { maxRequests });

  // Upload strictement en mémoire RAM (aucun fichier brut écrit sur disque), limité à 10 Mo
  const uploadCourseFile = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_SIZE_BYTES, files: 1 }
  });

  // Dashboard Parents responsive (PC & Smartphone)
  app.get('/parent', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'parent.html'));
  });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      uptimeSec: Math.round(process.uptime()),
      wsClients: wss.clients.size,
      activeProfileId: sharedState.profileId,
      unreadAlerts: countUnreadAlerts(db),
      provider: provider.name,
      model: provider.model,
      webSearch: searchProvider.isConfigured ? `${searchProvider.name} (${searchProvider.model})` : 'disabled',
      tts: ttsProvider.isConfigured ? `${ttsProvider.name} (${ttsProvider.modelId})` : 'browser-fallback'
    });
  });

  // --- Synthèse vocale ElevenLabs Flash v2.5 (voix modifiables depuis le navigateur) ---
  app.get('/api/tts/voices', async (req, res) => {
    const saved = getSavedTtsConfig(db);
    if (!ttsProvider.isConfigured) {
      return res.json({
        enabled: false,
        provider: ttsProvider.name,
        modelId: ttsProvider.modelId,
        selectedVoiceId: saved.voiceId,
        selectedVoiceName: saved.voiceName,
        effect: saved.effect || 'peluche',
        engine: 'browser',
        voices: []
      });
    }

    try {
      const forceRefresh = req.query.refresh === '1';
      const voices = await ttsProvider.listVoices({ forceRefresh });
      return res.json({
        enabled: true,
        provider: ttsProvider.name,
        modelId: ttsProvider.modelId,
        selectedVoiceId: saved.voiceId,
        selectedVoiceName: saved.voiceName,
        effect: saved.effect || 'peluche',
        speed: saved.speed ?? 0.9,
        engine: saved.engine,
        voices
      });
    } catch (err) {
      return res.status(err.status || 502).json({
        enabled: true,
        error: 'TTS_VOICES_ERROR',
        message: err.message,
        selectedVoiceId: saved.voiceId,
        effect: saved.effect || 'peluche',
        speed: saved.speed ?? 0.9,
        engine: saved.engine,
        voices: []
      });
    }
  });

  app.put('/api/tts/voice', (req, res) => {
    const { voiceId, voiceName, engine, effect, speed } = req.body || {};
    const updated = saveTtsConfig(db, { voiceId, voiceName, engine, effect, speed });
    broadcast({
      type: 'tts_voice_changed',
      tts: {
        enabled: Boolean(ttsProvider.isConfigured),
        modelId: ttsProvider.modelId,
        ...updated
      }
    });
    return res.json(updated);
  });

  app.post('/api/tts/speak', async (req, res) => {
    try {
      const saved = getSavedTtsConfig(db);
      const companion = getCompanionSettings(db);
      const { text, voiceId, emotion, effect, speed, lowBattery, strict, language } = req.body || {};
      const isTired = lowBattery !== undefined ? Boolean(lowBattery) : sharedState.battery <= 10;
      const isStrict = strict !== undefined ? Boolean(strict) : (emotion === 'serious' || sharedState.strict || sharedState.boss.active || sharedState.raid.active);
      const audio = await ttsProvider.synthesize({
        text,
        voiceId: voiceId || saved.voiceId,
        emotion: emotion || sharedState.emotion,
        effect: effect || saved.effect || 'peluche',
        speed: speed !== undefined ? speed : (saved.speed ?? 0.9),
        lowBattery: isTired,
        strict: isStrict,
        language: language || companion.language || 'fr'
      });

      res.setHeader('Content-Type', audio.contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-TTS-Model', audio.modelId);
      res.setHeader('X-TTS-Voice', audio.voiceId);
      return res.send(audio.buffer);
    } catch (err) {
      return res.status(err.status || 502).json({
        error: 'TTS_SPEAK_ERROR',
        message: err.message
      });
    }
  });

  app.get('/api/usage', (_req, res) => {
    res.json(getDailyUsage(db, maxRequests));
  });

  // --- Multi-profils enfants (Wissem, Jessim...) ---
  app.get('/api/profiles', (_req, res) => {
    res.json({
      activeProfileId: sharedState.profileId,
      profiles: listProfiles(db)
    });
  });

  app.post('/api/profiles', (req, res) => {
    try {
      const profile = createProfile(db, req.body || {});
      broadcast({ type: 'profiles_updated', profiles: listProfiles(db), activeProfileId: sharedState.profileId });
      return res.status(201).json(profile);
    } catch (err) {
      return res.status(err.status || 400).json({ error: 'PROFILE_ERROR', message: err.message });
    }
  });

  app.post('/api/profiles/:id/select', (req, res) => {
    const target = getProfileById(db, req.params.id);
    if (!target) {
      return res.status(404).json({ error: 'PROFILE_NOT_FOUND', message: 'Profil introuvable.' });
    }
    if (target.id !== sharedState.profileId) {
      resetFreeChatSession();
    }
    sharedState.profileId = target.id;
    sharedState.nodeId = getNextNodeToReview(db, target.id)?.id || null;
    broadcast({
      type: 'profile_changed',
      profileId: target.id,
      nodeId: sharedState.nodeId,
      profile: target,
      profiles: listProfiles(db),
      memory: target.memory
    });
    broadcastXiaozhiSync();
    return res.json({ activeProfileId: target.id, nodeId: sharedState.nodeId, profile: target });
  });

  app.delete('/api/profiles/:id', (req, res) => {
    if (req.params.id === 'default') {
      return res.status(400).json({ error: 'CANNOT_DELETE_DEFAULT', message: 'Impossible de supprimer le profil principal.' });
    }
    const deleted = deleteProfile(db, req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'PROFILE_NOT_FOUND', message: 'Profil introuvable.' });
    }
    sharedState.historyByProfile.delete(req.params.id);
    if (sharedState.profileId === req.params.id) {
      sharedState.profileId = 'default';
      sharedState.nodeId = getNextNodeToReview(db, 'default')?.id || null;
    }
    const active = getProfileById(db, sharedState.profileId);
    broadcast({
      type: 'profile_changed',
      profileId: sharedState.profileId,
      nodeId: sharedState.nodeId,
      profile: active,
      profiles: listProfiles(db),
      memory: active?.memory || getUserMemory(db)
    });
    broadcastXiaozhiSync();
    return res.json({ deleted: true, activeProfileId: sharedState.profileId });
  });

  // --- Mémoire longue par profil ---
  app.get('/api/memory', (req, res) => {
    const pid = String(req.query.profileId || sharedState.profileId || 'default');
    res.json({
      profileId: pid,
      memory: getUserMemory(db, pid),
      history: getRecentChatHistory(db, 20, pid)
    });
  });

  app.put('/api/memory', (req, res) => {
    const pid = String(req.query.profileId || req.body?.profileId || sharedState.profileId || 'default');
    const updated = updateUserMemory(db, req.body || {}, { replace: true, profileId: pid });
    broadcast({ type: 'memory_updated', profileId: pid, memory: updated, profiles: listProfiles(db) });
    res.json(updated);
  });

  app.delete('/api/memory', (req, res) => {
    const pid = String(req.query.profileId || sharedState.profileId || 'default');
    const fresh = resetUserMemory(db, pid);
    sharedState.historyByProfile.set(pid, []);
    broadcast({ type: 'memory_updated', profileId: pid, memory: fresh, profiles: listProfiles(db) });
    res.json(fresh);
  });

  // Consolidation manuelle 1-clic de la mémoire (résolution contradictions, dédoublonnage, tri fratrie)
  app.post('/api/memory/consolidate', quotaMiddleware, async (req, res) => {
    try {
      const pid = String(req.query.profileId || req.body?.profileId || sharedState.profileId || 'default');
      const result = await consolidateProfileMemory(db, provider, pid);
      const usage = recordUsage(db, {
        requests: 1,
        tokensIn: result.usage?.tokensIn || 0,
        tokensOut: result.usage?.tokensOut || 0
      });
      const profiles = listProfiles(db);
      broadcast({
        type: 'memory_updated',
        profileId: pid,
        memory: result.memory,
        profiles,
        consolidated: true
      });
      return res.json({
        ...result,
        profiles,
        usage
      });
    } catch (err) {
      return res.status(err.status || 500).json({
        error: err.code || 'CONSOLIDATE_ERROR',
        message: err.message
      });
    }
  });

  // --- API Dashboard Parents (Vue globale, Analytics/Défis + Alertes de sécurité enfant) ---
  app.get('/api/parent/overview', (req, res) => {
    const filterPid = String(req.query.profileId || 'all');
    const activePid = filterPid === 'all' ? sharedState.profileId : filterPid;
    res.json({
      activeProfileId: sharedState.profileId,
      selectedProfileId: filterPid,
      profiles: listProfiles(db),
      activeMemory: getUserMemory(db, activePid),
      nodes: listNodes(db, filterPid),
      edges: listEdges(db, filterPid),
      history: getRecentChatHistory(db, 50, filterPid),
      alerts: listParentAlerts(db, { profileId: filterPid, limit: 80 }),
      unreadAlerts: countUnreadAlerts(db),
      analytics: getParentAnalytics(db, filterPid),
      exams: listExams(db, filterPid),
      gamification: getProfileGamification(db, activePid),
      pinStatus: getParentPinStatus(db),
      usage: getDailyUsage(db, maxRequests),
      provider: provider.name
    });
  });

  // --- Code PIN Parent (4 chiffres) ---
  app.get('/api/parent/pin/status', (_req, res) => {
    res.json(getParentPinStatus(db));
  });

  app.post('/api/parent/pin/verify', (req, res) => {
    const valid = verifyParentPin(db, req.body?.pin);
    res.status(valid ? 200 : 401).json({ valid });
  });

  app.put('/api/parent/pin', (req, res) => {
    try {
      const currentStatus = getParentPinStatus(db);
      if (currentStatus.enabled && !verifyParentPin(db, req.body?.currentPin)) {
        return res.status(401).json({ error: 'INVALID_PIN', message: 'Code PIN actuel incorrect.' });
      }
      const next = setParentPin(db, req.body?.pin);
      return res.json(next);
    } catch (err) {
      return res.status(err.status || 400).json({ error: 'PIN_ERROR', message: err.message });
    }
  });

  app.delete('/api/parent/pin', (req, res) => {
    const currentStatus = getParentPinStatus(db);
    if (currentStatus.enabled && !verifyParentPin(db, req.body?.currentPin)) {
      return res.status(401).json({ error: 'INVALID_PIN', message: 'Code PIN actuel incorrect.' });
    }
    return res.json(clearParentPin(db));
  });

  // --- Mode Dodo (Couvre-feu horaire par enfant) ---
  app.put('/api/profiles/:id/sleep', (req, res) => {
    const target = getProfileById(db, req.params.id);
    if (!target) {
      return res.status(404).json({ error: 'PROFILE_NOT_FOUND', message: 'Profil introuvable.' });
    }
    const patch = {
      sleep_enabled: Boolean(req.body?.sleep_enabled),
      sleep_start: normalizeHHMM(req.body?.sleep_start, '20:30'),
      sleep_end: normalizeHHMM(req.body?.sleep_end, '07:30'),
      sleep_allow_story: req.body?.sleep_allow_story !== false
    };
    const updatedMemory = updateUserMemory(db, patch, { profileId: target.id });
    const sleep = getSleepScheduleStatus(updatedMemory);
    broadcast({ type: 'sleep_updated', profileId: target.id, sleep });
    return res.json({ profileId: target.id, sleep, memory: updatedMemory });
  });

  // --- Calendrier des Contrôles & Évaluations ---
  app.get('/api/exams', (req, res) => {
    const pid = String(req.query.profileId || sharedState.profileId || 'all');
    res.json({
      exams: listExams(db, pid),
      upcoming: pid === 'all' ? [] : getUpcomingExams(db, pid)
    });
  });

  app.post('/api/exams', (req, res) => {
    try {
      const pid = req.body?.profileId || sharedState.profileId || 'default';
      const exam = createExam(db, {
        profileId: pid,
        title: req.body?.title,
        subject: req.body?.subject,
        examDate: req.body?.examDate || req.body?.exam_date
      });
      broadcast({ type: 'exams_updated', profileId: pid, exams: listExams(db, pid), upcoming: getUpcomingExams(db, pid) });
      return res.status(201).json(exam);
    } catch (err) {
      return res.status(err.status || 400).json({ error: 'EXAM_ERROR', message: err.message });
    }
  });

  app.patch('/api/exams/:id', (req, res) => {
    const updated = updateExamStatus(db, req.params.id, String(req.body?.status || 'done'));
    if (!updated) {
      return res.status(404).json({ error: 'EXAM_NOT_FOUND', message: 'Contrôle introuvable.' });
    }
    broadcast({
      type: 'exams_updated',
      profileId: updated.profile_id,
      exams: listExams(db, updated.profile_id),
      upcoming: getUpcomingExams(db, updated.profile_id)
    });
    return res.json(updated);
  });

  app.delete('/api/exams/:id', (req, res) => {
    const deleted = deleteExam(db, req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'EXAM_NOT_FOUND', message: 'Contrôle introuvable.' });
    }
    broadcast({ type: 'exams_updated', profileId: sharedState.profileId });
    return res.json({ deleted: true });
  });

  // --- Gamification : XP, Séries & Accessoires 360x360 ---
  app.get('/api/gamification', (req, res) => {
    const pid = String(req.query.profileId || sharedState.profileId || 'default');
    res.json(getProfileGamification(db, pid));
  });

  app.put('/api/gamification/accessory', (req, res) => {
    try {
      const pid = String(req.body?.profileId || sharedState.profileId || 'default');
      const gami = equipAccessory(db, pid, String(req.body?.accessoryId || 'none'));
      broadcast({ type: 'gamification_updated', profileId: pid, gamification: gami });
      broadcastXiaozhiSync({ accessory: gami.equippedAccessory });
      return res.json(gami);
    } catch (err) {
      return res.status(err.status || 400).json({ error: 'ACCESSORY_ERROR', message: err.message });
    }
  });

  // --- Aide aux Devoirs Photo (Socratique Vision, 100 % RAM, zéro fichier disque) ---
  app.post('/api/tutor/homework-photo', quotaMiddleware, (req, res) => {
    uploadCourseFile.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        return res.status(400).json({ error: 'UPLOAD_ERROR', message: uploadErr.message });
      }
      try {
        if (!req.file?.buffer) {
          return res.status(400).json({ error: 'MISSING_IMAGE', message: 'Veuillez joindre une photo de votre exercice.' });
        }
        const parsed = await parseUploadedCourseFile(req.file);
        if (!parsed?.inlineData?.mimeType?.startsWith('image/')) {
          return res.status(400).json({
            error: 'NOT_AN_IMAGE',
            message: 'Le mode Aide Devoirs Photo accepte uniquement les images (PNG, JPG, WEBP).'
          });
        }
        const pid =
          req.body?.profileId && getProfileById(db, req.body.profileId)
            ? req.body.profileId
            : sharedState.profileId || 'default';
        const question = String(req.body?.question || '').trim().slice(0, 400);
        const memory = getUserMemory(db, pid);

        const sleepStatus = getSleepScheduleStatus(memory);
        if (sleepStatus.active) {
          return res.status(403).json({
            error: 'SLEEP_CURFEW',
            message: `Mode Dodo actif jusqu'à ${sleepStatus.end} ! On reprendra tes devoirs demain matin.`
          });
        }

        const t0 = Date.now();
        const hint = await provider.generateHomeworkHint({
          inlineData: parsed.inlineData,
          question,
          memory
        });
        const latencyMs = Date.now() - t0;

        recordActivityEvent(db, { profileId: pid, eventType: 'homework_photo', meta: { filename: parsed.filename } });
        appendChatHistory(db, {
          profileId: pid,
          role: 'user',
          content: `[Photo devoir : ${parsed.filename}] ${question || 'Aide-moi sur cet exercice'}`,
          mode: 'socratique'
        });
        appendChatHistory(db, {
          profileId: pid,
          role: 'assistant',
          content: hint.text,
          mode: 'socratique'
        });
        const usage = recordUsage(db, {
          requests: 1,
          tokensIn: hint.usage?.tokensIn || 0,
          tokensOut: hint.usage?.tokensOut || 0
        });
        const gamification = getProfileGamification(db, pid);

        sharedState.emotion = hint.emotion || 'thinking';
        broadcast({
          type: 'user_echo',
          text: `📷 Photo d'exercice envoyée${question ? ` : ${question}` : ''}`,
          mode: 'socratique',
          strict: false
        });
        broadcast({
          type: 'tutor_reply',
          text: hint.text,
          emotion: hint.emotion || 'thinking',
          mode: 'socratique',
          strict: false,
          profileId: pid,
          nodeTitle: '📷 Aide Devoirs Photo',
          latencyMs,
          provider: provider.name
        });
        broadcast({ type: 'gamification_updated', profileId: pid, gamification });

        return res.json({
          text: hint.text,
          emotion: hint.emotion || 'thinking',
          latencyMs,
          gamification,
          usage
        });
      } catch (err) {
        return res.status(err.status || 500).json({
          error: err.code || 'HOMEWORK_PHOTO_ERROR',
          message: err.message
        });
      }
    });
  });

  app.get('/api/parent/alerts', (req, res) => {
    const profileId = String(req.query.profileId || 'all');
    const status = String(req.query.status || 'all');
    res.json({
      alerts: listParentAlerts(db, { profileId, status, limit: 100 }),
      unreadAlerts: countUnreadAlerts(db)
    });
  });

  app.patch('/api/parent/alerts/:id', (req, res) => {
    const status = String(req.body?.status || 'read');
    const updated = updateParentAlertStatus(db, req.params.id, status);
    if (!updated) {
      return res.status(404).json({ error: 'ALERT_NOT_FOUND', message: 'Alerte introuvable ou statut invalide.' });
    }
    res.json({ alert: updated, unreadAlerts: countUnreadAlerts(db) });
  });

  app.delete('/api/parent/alerts/:id', (req, res) => {
    const deleted = deleteParentAlert(db, req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'ALERT_NOT_FOUND', message: 'Alerte introuvable.' });
    }
    res.json({ deleted: true, unreadAlerts: countUnreadAlerts(db) });
  });

  app.post('/api/parent/alerts/resolve-all', (req, res) => {
    const profileId = String(req.body?.profileId || req.query.profileId || 'all');
    const resolvedCount = resolveAllParentAlerts(db, profileId);
    res.json({ resolvedCount, unreadAlerts: countUnreadAlerts(db) });
  });

  app.get('/api/graph', (req, res) => {
    const requestedPid = String(req.query.profileId || sharedState.profileId || 'default');
    const graphPid = requestedPid === 'all' ? 'all' : requestedPid;
    const memPid = requestedPid === 'all' ? sharedState.profileId || 'default' : requestedPid;
    res.json({
      profileId: graphPid,
      nodes: listNodes(db, graphPid),
      edges: listEdges(db, graphPid),
      nextToReview: getNextNodeToReview(db, memPid),
      weakNodes: getWeakNodes(db, memPid),
      bossEligibleNodes: getBossEligibleNodes(db, memPid),
      activeProfileId: sharedState.profileId,
      profiles: listProfiles(db),
      memory: getUserMemory(db, memPid),
      focusPlan: computeFocusPlan(getUserMemory(db, memPid)),
      gamification: getProfileGamification(db, memPid),
      sleep: getSleepScheduleStatus(getUserMemory(db, memPid)),
      upcomingExams: getUpcomingExams(db, memPid),
      unreadAlerts: countUnreadAlerts(db),
      usage: getDailyUsage(db, maxRequests),
      provider: provider.name
    });
  });

  app.get('/api/graph/next', (req, res) => {
    const pid = String(req.query.profileId || sharedState.profileId || 'default');
    const next = getNextNodeToReview(db, pid);
    res.json({ next, profileId: pid });
  });

  app.get('/api/graph/weak', (req, res) => {
    const pid = String(req.query.profileId || sharedState.profileId || 'default');
    res.json({
      profileId: pid,
      weakNodes: getWeakNodes(db, pid),
      bossEligibleNodes: getBossEligibleNodes(db, pid)
    });
  });

  app.get('/api/graph/context/:id', (req, res) => {
    const ctx = getContextSubgraph(db, req.params.id, 2);
    if (!ctx.active) {
      return res.status(404).json({ error: 'NODE_NOT_FOUND', message: 'Nœud introuvable.' });
    }
    return res.json(ctx);
  });

  app.post('/api/graph/nodes', (req, res) => {
    const { id, titre, resume, type, score_maitrise, profileId, profile_id, course_title, courseTitle } = req.body || {};
    if (!titre || !String(titre).trim()) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Le champ "titre" est requis.' });
    }
    const targetPid = profileId || profile_id || sharedState.profileId || 'default';
    const node = upsertNode(db, {
      id,
      profile_id: targetPid,
      course_title: course_title || courseTitle || '',
      titre,
      resume,
      type,
      score_maitrise
    });
    broadcast({ type: 'graph_updated', updatedNode: node, profileId: targetPid });
    return res.status(201).json(node);
  });

  app.post('/api/graph/reassign', (req, res) => {
    try {
      const { nodeIds, targetProfileId } = req.body || {};
      const movedCount = reassignNodesProfile(db, nodeIds, targetProfileId);
      sharedState.nodeId = getNextNodeToReview(db, sharedState.profileId)?.id || null;
      broadcast({ type: 'graph_updated', reassignedCount: movedCount, targetProfileId });
      return res.json({ movedCount, targetProfileId });
    } catch (err) {
      return res.status(err.status || 400).json({ error: 'REASSIGN_ERROR', message: err.message });
    }
  });

  app.patch('/api/graph/nodes/:id/score', (req, res) => {
    const existing = getNodeById(db, req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'NODE_NOT_FOUND', message: 'Nœud introuvable.' });
    }
    const nextScore = Math.max(0, Math.min(3, Math.trunc(Number(req.body?.score_maitrise) || 0)));
    const updated = upsertNode(db, {
      ...existing,
      score_maitrise: nextScore,
      last_seen: new Date().toISOString()
    });
    broadcast({ type: 'graph_updated', updatedNode: updated });
    return res.json(updated);
  });

  app.delete('/api/graph/nodes/:id', (req, res) => {
    const deleted = deleteNode(db, req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'NODE_NOT_FOUND', message: 'Nœud introuvable.' });
    }
    if (sharedState.nodeId === req.params.id) {
      sharedState.nodeId = getNextNodeToReview(db, sharedState.profileId)?.id || null;
    }
    broadcast({ type: 'graph_updated', deletedNodeId: req.params.id });
    return res.json({ deleted: true, id: req.params.id });
  });

  app.post('/api/graph/edges', (req, res) => {
    const { source_id, target_id, relation } = req.body || {};
    if (!source_id || !target_id) {
      return res
        .status(400)
        .json({ error: 'VALIDATION_ERROR', message: 'source_id et target_id sont requis.' });
    }
    try {
      const inserted = upsertEdge(db, { source_id, target_id, relation });
      broadcast({ type: 'graph_updated' });
      return res.status(201).json({ inserted, source_id, target_id, relation });
    } catch (err) {
      return res.status(400).json({ error: 'EDGE_ERROR', message: err.message });
    }
  });

  // Ingestion d'un cours en 1 seul appel LLM -> nodes + edges SQLite rattachés au profil enfant choisi
  app.post('/api/graph/ingest', quotaMiddleware, async (req, res) => {
    try {
      const { title, text, profileId } = req.body || {};
      const targetPid =
        profileId && getProfileById(db, profileId) ? profileId : sharedState.profileId || 'default';
      const result = await ingestCourse(db, provider, { title, text, profileId: targetPid });

      const usage = recordUsage(db, {
        requests: 1,
        tokensIn: result.usage?.tokensIn || 0,
        tokensOut: result.usage?.tokensOut || 0
      });

      if (targetPid === sharedState.profileId && !sharedState.nodeId && result.nodes.length > 0) {
        sharedState.nodeId = result.nodes[0].id;
      }

      broadcast({
        type: 'graph_updated',
        profileId: targetPid,
        ingestedCount: result.nodes.length,
        usage
      });

      return res.status(201).json({
        profileId: targetPid,
        courseRoot: result.courseRoot,
        nodes: result.nodes,
        edges: result.edges,
        usage,
        security: result.security
      });
    } catch (err) {
      const status = err.status || 500;
      return res.status(status).json({
        error: err.code || 'INGEST_ERROR',
        message: err.message
      });
    }
  });

  // Ingestion de cours avec pièce jointe (PDF, DOCX, XLSX, PPTX, Images, HTML, MD, TXT, CSV)
  app.post('/api/graph/ingest-file', quotaMiddleware, (req, res) => {
    uploadCourseFile.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        const isSize = uploadErr.code === 'LIMIT_FILE_SIZE';
        return res.status(isSize ? 413 : 400).json({
          error: isSize ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR',
          message: isSize
            ? 'Fichier trop volumineux (limite maximale : 10 Mo).'
            : uploadErr.message
        });
      }

      try {
        const title = req.body?.title || '';
        const text = req.body?.text || '';
        const requestedPid = req.body?.profileId || '';
        const targetPid =
          requestedPid && getProfileById(db, requestedPid) ? requestedPid : sharedState.profileId || 'default';
        const attachment = req.file ? parseUploadedCourseFile(req.file) : null;

        const result = await ingestCourse(db, provider, { title, text, attachment, profileId: targetPid });

        const usage = recordUsage(db, {
          requests: 1,
          tokensIn: result.usage?.tokensIn || 0,
          tokensOut: result.usage?.tokensOut || 0
        });

        if (targetPid === sharedState.profileId && !sharedState.nodeId && result.nodes.length > 0) {
          sharedState.nodeId = result.nodes[0].id;
        }

        broadcast({
          type: 'graph_updated',
          profileId: targetPid,
          ingestedCount: result.nodes.length,
          usage
        });

        return res.status(201).json({
          profileId: targetPid,
          courseRoot: result.courseRoot,
          nodes: result.nodes,
          edges: result.edges,
          usage,
          security: result.security,
          file: attachment
            ? {
                filename: attachment.filename,
                ext: attachment.ext,
                kind: attachment.kind,
                sizeBytes: attachment.sizeBytes
              }
            : null
        });
      } catch (err) {
        const status = err.status || 500;
        return res.status(status).json({
          error: err.code || 'INGEST_FILE_ERROR',
          message: err.message
        });
      }
    });
  });

  // Fallback HTTP pour envoyer un message tuteur (diffuse aussi sur le miroir WebSocket)
  app.post('/api/chat', quotaMiddleware, async (req, res) => {
    const { text, mode, nodeId, strict, profileId } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Le champ "text" est requis.' });
    }

    try {
      const activePid = profileId && getProfileById(db, profileId) ? profileId : sharedState.profileId;
      const cleanMessage = String(text).trim();
      let resolvedMode = normalizeMode(mode || sharedState.mode);
      let resolvedNodeId = nodeId !== undefined ? nodeId : sharedState.nodeId;

      if (resolvedMode === 'libre' && sharedState.freeChatSession.pendingOfferActive) {
        const suggestedNodeId = sharedState.freeChatSession.pendingOfferNodeId;
        sharedState.freeChatSession.pendingOfferActive = false;
        sharedState.freeChatSession.pendingOfferNodeId = null;
        if (AFFIRMATIVE_RE.test(cleanMessage)) {
          resolvedMode = 'quiz';
          if (suggestedNodeId) resolvedNodeId = suggestedNodeId;
          resetFreeChatSession(false);
        }
      }
      syncFreeChatSessionForMode(resolvedMode);
      sharedState.mode = resolvedMode;
      const freeChatNudge = computeFreeChatNudge(resolvedMode, activePid);

      let replied = false;
      await handleTutorTurn({
        db,
        provider,
        searchProvider,
        message: cleanMessage,
        mode: resolvedMode,
        nodeId: resolvedNodeId,
        profileId: activePid,
        history: getProfileHistory(activePid),
        maxRequests,
        strict: typeof strict === 'boolean' ? strict : sharedState.strict,
        pomodoro: getLivePomodoro(),
        boss: sharedState.boss,
        raid: getLiveRaid(),
        freeChatNudge,
        battery: sharedState.battery,
        onReply(reply) {
          replied = true;
          sharedState.emotion = reply.emotion;
          if (reply.nodeId) sharedState.nodeId = reply.nodeId;
          if (reply.profileId && reply.profileId !== sharedState.profileId) {
            sharedState.profileId = reply.profileId;
            sharedState.nodeId = reply.nodeId || getNextNodeToReview(db, reply.profileId)?.id || null;
            resetFreeChatSession();
          }
          if (reply.switchedProfile) {
            broadcast({
              type: 'profile_changed',
              profileId: reply.switchedProfile.id,
              nodeId: sharedState.nodeId,
              profile: reply.switchedProfile,
              profiles: listProfiles(db),
              memory: reply.switchedProfile.memory,
              autoSwitched: true
            });
          }
          if (reply.proactiveStudyNudge?.triggered) {
            markFreeChatNudgeDelivered(reply.proactiveStudyNudge);
          }
          pushHistory('user', cleanMessage, reply.profileId || activePid);
          pushHistory('assistant', reply.text, reply.profileId || activePid);

          broadcast({ type: 'tutor_reply', ...reply });
          res.json(reply);
        },
        onAsyncUpdate(asyncResult) {
          broadcast({
            type: 'graph_updated',
            updatedNode: asyncResult.updatedNode,
            masteryDelta: asyncResult.masteryDelta,
            usage: asyncResult.usage
          });
        }
      });

      if (!replied && !res.headersSent) {
        res.status(500).json({ error: 'NO_REPLY', message: 'Aucune réponse générée.' });
      }
    } catch (err) {
      if (!res.headersSent) {
        res.status(err.status || 500).json({ error: err.code || 'CHAT_ERROR', message: err.message });
      }
    }
  });

  // --- Endpoints OTA Wi-Fi matériel Xiaozhi-ESP32 (/xiaozhi/ota*) ---
  // Stockage atomique dans <dataDir>/ota/ (persistant sur volume Docker, protégé par DEVICE_TOKEN)
  const resolvedDbPath = options.dbPath || process.env.DB_PATH || './data/tuteur.db';
  const otaDir =
    options.otaDir ||
    (resolvedDbPath === ':memory:'
      ? path.join(os.tmpdir(), `tuteur-ota-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
      : path.join(path.dirname(path.resolve(resolvedDbPath)), 'ota'));
  const otaBinPath = path.join(otaDir, 'firmware.bin');
  const otaMetaPath = path.join(otaDir, 'metadata.json');
  const MAX_OTA_BYTES = 4128768; // Taille exacte partition ota_0 (0x3f0000 = 3.93 Mo)

  function readOtaMetadata() {
    try {
      if (!fs.existsSync(otaBinPath) || !fs.existsSync(otaMetaPath)) return null;
      const meta = JSON.parse(fs.readFileSync(otaMetaPath, 'utf8'));
      const stat = fs.statSync(otaBinPath);
      if (!meta?.version || stat.size <= 0) return null;
      return { ...meta, size: stat.size };
    } catch {
      return null;
    }
  }

  const handleXiaozhiOta = (req, res) => {
    const token = extractWsToken(req);
    if (!verifyDeviceToken(token, deviceToken)) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid DEVICE_TOKEN' });
      return;
    }
    const meta = readOtaMetadata();
    res.json(
      buildXiaozhiOtaResponse({
        req,
        deviceToken,
        firmwareVersion: meta?.version || '2.6.0',
        firmwareUrl: meta ? 'AUTO' : '',
        force: meta?.force ? 1 : 0
      })
    );
  };
  app.get(['/xiaozhi/ota', '/xiaozhi/ota/'], handleXiaozhiOta);
  app.post(['/xiaozhi/ota', '/xiaozhi/ota/'], handleXiaozhiOta);

  // Upload privé du binaire applicatif xiaozhi.bin par GitHub Actions (authentifié par DEVICE_TOKEN)
  app.post(
    '/xiaozhi/ota/upload',
    express.raw({ type: 'application/octet-stream', limit: '4500kb' }),
    (req, res) => {
      const token = extractWsToken(req);
      if (!verifyDeviceToken(token, deviceToken)) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid DEVICE_TOKEN' });
      }
      const version = String(req.query.version || req.headers['x-firmware-version'] || '').trim();
      if (!/^\d+\.\d+\.\d+$/.test(version)) {
        return res.status(400).json({ error: 'INVALID_VERSION', message: 'Version attendue au format X.Y.Z (ex: 2.6.10).' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length < 32 || req.body.length > MAX_OTA_BYTES) {
        return res.status(400).json({ error: 'INVALID_BINARY_SIZE', message: 'Taille de firmware invalide (max 3,93 Mo).' });
      }
      // Vérifie l'octet magique ESP32 (0xE9) pour empêcher tout upload corrompu (HTML/ZIP/etc.)
      if (req.body[0] !== 0xe9) {
        return res.status(400).json({
          error: 'INVALID_ESP32_IMAGE',
          message: 'Fichier invalide : octet magique ESP32 (0xE9) manquant. Envoyez xiaozhi.bin (pas merged-binary.bin).'
        });
      }

      fs.mkdirSync(otaDir, { recursive: true });
      const tmpBin = `${otaBinPath}.tmp`;
      const tmpMeta = `${otaMetaPath}.tmp`;
      const sha256 = crypto.createHash('sha256').update(req.body).digest('hex');
      const meta = {
        version,
        board: String(req.query.board || req.headers['x-firmware-board'] || 'waveshare/esp32-s3-touch-lcd-1.85').slice(0, 80),
        size: req.body.length,
        sha256,
        force: String(req.query.force || '') === '1' ? 1 : 0,
        uploadedAt: new Date().toISOString()
      };
      fs.writeFileSync(tmpBin, req.body);
      fs.renameSync(tmpBin, otaBinPath);
      fs.writeFileSync(tmpMeta, JSON.stringify(meta, null, 2));
      fs.renameSync(tmpMeta, otaMetaPath);

      console.log(`[OTA Wi-Fi] Nouveau firmware prêt : v${meta.version} (${(meta.size / 1024).toFixed(1)} Ko, sha256=${sha256.slice(0, 12)})`);
      return res.json({ ok: true, firmware: meta });
    }
  );

  // Téléchargement binaire HTTPS brut (Content-Length exact exigé par Ota::Upgrade sur ESP32-S3)
  app.get('/xiaozhi/ota/firmware.bin', (req, res) => {
    const token = extractWsToken(req);
    if (!verifyDeviceToken(token, deviceToken)) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid DEVICE_TOKEN' });
    }
    const meta = readOtaMetadata();
    if (!meta) {
      return res.status(404).json({ error: 'NO_FIRMWARE', message: 'Aucun firmware OTA disponible.' });
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(meta.size));
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('Content-Disposition', `attachment; filename="peluche-v${meta.version}.bin"`);
    res.setHeader('X-Firmware-Version', meta.version);
    const stream = fs.createReadStream(otaBinPath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
    });
    stream.pipe(res);
  });

  // Statut OTA & Paramètres Peluche côté interface admin web
  app.get('/api/parent/persona', (_req, res) => {
    res.json({
      coreReadOnly: CORE_SELF_AWARENESS_TEXT,
      tonePresets: Object.values(PARENT_TONE_PRESETS),
      custom: getParentPersonaConfig(db)
    });
  });

  app.put('/api/parent/persona', (req, res) => {
    // Le fonctionnement de base (coreReadOnly) est STRICTEMENT immuable et jamais modifiable via cette API
    const updated = updateParentPersonaConfig(db, req.body || {});
    res.json({
      coreReadOnly: CORE_SELF_AWARENESS_TEXT,
      tonePresets: Object.values(PARENT_TONE_PRESETS),
      custom: updated
    });
  });

  app.get('/api/companion', (_req, res) => {
    res.json(getCompanionSettings(db));
  });

  app.put('/api/companion', (req, res) => {
    const updated = updateCompanionSettings(db, req.body || {});
    broadcast({ type: 'companion_updated', companion: updated });
    broadcastXiaozhiSync({
      companion_name: updated.name,
      volume: updated.volume,
      brightness: updated.brightness,
      auto_brightness: updated.autoBrightness,
      touch_sensitivity: updated.touchSensitivity,
      language: updated.language,
      auto_sleep_min: updated.autoSleepMinutes
    });
    res.json(updated);
  });

  app.get('/api/ota/status', (_req, res) => {
    const meta = readOtaMetadata();
    res.json({ available: Boolean(meta), firmware: meta });
  });

  app.delete('/api/ota/firmware', (_req, res) => {
    try {
      if (fs.existsSync(otaBinPath)) fs.unlinkSync(otaBinPath);
      if (fs.existsSync(otaMetaPath)) fs.unlinkSync(otaMetaPath);
    } catch {
      // ignore
    }
    res.json({ deleted: true });
  });

  function close() {
    clearInterval(heartbeatInterval);
    for (const client of wss.clients) {
      client.terminate();
    }
    for (const client of xiaozhiWss.clients) {
      client.terminate();
    }
    wss.close();
    xiaozhiWss.close();
    return new Promise((resolve) => {
      server.close(() => {
        try {
          db.close();
        } catch {
          // ignore already closed
        }
        resolve();
      });
    });
  }

  return { app, server, wss, xiaozhiWss, db, provider, searchProvider, ttsProvider, close };
}

// Lancement direct uniquement lorsque exécuté comme point d'entrée principal
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  const port = Number.parseInt(process.env.PORT || '3000', 10);
  const instance = createTuteurServer();

  instance.server.listen(port, '0.0.0.0', () => {
    console.log(`[Tuteur-IA] Serveur prêt sur http://localhost:${port}`);
    console.log(`[Tuteur-IA] WebSocket ESP32/Simulateur sur ws://localhost:${port}/ws`);
    console.log(`[Tuteur-IA] Provider IA actif : ${instance.provider.name} (${instance.provider.model})`);
    console.log(
      `[Tuteur-IA] Recherche Web Perplexity : ${
        instance.searchProvider.isConfigured ? `ACTIVE (${instance.searchProvider.model})` : 'inactive (ajoutez PERPLEXITY_API_KEY dans .env)'
      }`
    );
    console.log(
      `[Tuteur-IA] Voix ElevenLabs : ${
        instance.ttsProvider.isConfigured ? `ACTIVE (${instance.ttsProvider.modelId})` : 'inactive (voix navigateur par défaut — ajoutez ELEVENLABS_API_KEY dans .env)'
      }`
    );
  });

  const shutdown = async (signal) => {
    console.log(`\n[Tuteur-IA] Arrêt propre (${signal})...`);
    await instance.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

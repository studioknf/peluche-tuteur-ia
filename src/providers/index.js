import { createGeminiProvider } from './gemini.js';

/**
 * Provider Mock léger pour les tests locaux/unitaires sans clé API externe.
 * Implémente exactement la même interface que GeminiProvider (Pattern Adapter).
 */
export function createMockProvider() {
  return {
    name: 'mock',
    model: 'mock-local-fast',

    async generateTutorReply({ userMessage, mode = 'quiz', strict = false, strictContext = null }) {
      const msg = String(userMessage || '').trim();
      const lower = msg.toLowerCase();

      const looksGood =
        msg.length > 18 ||
        lower.includes('parce que') ||
        lower.includes('donc') ||
        lower.includes('oui') ||
        lower.includes('exemple') ||
        lower.includes('formule');
      const looksUnsure =
        lower.includes('sais pas') || lower.includes('aucune idée') || lower.includes('aide');
      const looksVague =
        msg.length < 14 ||
        /\b(truc|machin|genre|en gros|bof|peut-être|au hasard|je crois|chais pas)\b/i.test(lower);

      // Mode Rouge : Irrespect détecté
      if (strictContext?.reason === 'disrespect') {
        return {
          text: "Hé, on se calme et on reste respectueux ! Je suis là pour t'aider, pas pour me faire insulter. On reprend proprement ?",
          emotion: 'serious',
          masteryDelta: 0,
          memoryNote: '',
          usage: { tokensIn: 70, tokensOut: 26 }
        };
      }

      // Mode Rouge : Anti-distraction Pomodoro
      if (strictContext?.reason === 'pomodoro_guard') {
        const mins = Math.max(1, Math.ceil(strictContext.pomodoroRemainingMin || 1));
        return {
          text: `Pas de blabla, on reste concentré. Il reste ${mins} minute${mins > 1 ? 's' : ''} !`,
          emotion: 'serious',
          masteryDelta: 0,
          memoryNote: '',
          usage: { tokensIn: 70, tokensOut: 22 }
        };
      }

      // Mode Rouge : Boss Final (score 2 -> 3, 3 questions d'affilée sans erreur, 10s)
      if (strictContext?.reason === 'boss_final') {
        if (looksUnsure || looksVague) {
          return {
            text: 'Faux ou trop imprécis. Série remise à zéro ! Donne une définition exacte en 10 secondes.',
            emotion: 'serious',
            masteryDelta: -1,
            memoryNote: '',
            usage: { tokensIn: 88, tokensOut: 26 }
          };
        }
        const nextStreak = (strictContext.bossStreak || 0) + 1;
        if (nextStreak >= 3) {
          return {
            text: '3 sur 3 sans faute ! Boss Final vaincu, le chapitre passe en maîtrise maximale !',
            emotion: 'happy',
            masteryDelta: 1,
            memoryNote: '',
            usage: { tokensIn: 88, tokensOut: 24 }
          };
        }
        return {
          text: `Validé (${nextStreak}/3). Zéro indice, 10 secondes : prouve-moi le mécanisme exact maintenant !`,
          emotion: 'serious',
          masteryDelta: 1,
          memoryNote: '',
          usage: { tokensIn: 88, tokensOut: 24 }
        };
      }

      // Mode Rouge : Raid Points Faibles (5 minutes commando sur score = 1)
      if (strictContext?.reason === 'raid_weak') {
        return {
          text: looksGood && !looksUnsure
            ? 'BIEN JOUÉ ! On ne relâche rien, enchaîne immédiatement sur le point suivant !'
            : 'Réveille-toi ! Pas d’excuse, attaque cette notion de front et donne-moi la règle exacte !',
          emotion: 'serious',
          masteryDelta: looksGood && !looksUnsure ? 1 : 0,
          memoryNote: '',
          usage: { tokensIn: 86, tokensOut: 26 }
        };
      }

      // Mode Rouge : Examinateur exigeant (Anti-bâclage) ou flag strict manuel
      if (strict || strictContext?.reason === 'anti_vague') {
        return {
          text: looksVague || looksUnsure
            ? 'Trop flou. Donne-moi la vraie formule ou un exemple concret.'
            : 'Correct. Aucun indice : cite maintenant l’exception ou la conséquence directe.',
          emotion: 'serious',
          masteryDelta: looksVague || looksUnsure ? 0 : 1,
          memoryNote: '',
          usage: { tokensIn: 82, tokensOut: 22 }
        };
      }

      // Extraction mémoire légère locale (mode mock / tests unitaires)
      const memoryUpdates = {};
      const nameMatch = msg.match(/je m[' ]appelle\s+([A-Za-zÀ-ÿ -]{2,35})/i);
      if (nameMatch) memoryUpdates.nom = nameMatch[1].trim();
      const ageMatch = msg.match(/j[' ]ai\s+(\d{1,2}\s*ans)/i);
      if (ageMatch) memoryUpdates.age = ageMatch[1].trim();
      const petMatch = msg.match(/(?:mon|un|une)\s+(chat|chien|lapin|hamster|oiseau|tortue)\s+(?:qui s[' ]appelle\s+|nomm[ée]\s+)?([A-Za-zÀ-ÿ]{2,20})?/i);
      if (petMatch) memoryUpdates.animaux = [petMatch[2] ? `${petMatch[1]} (${petMatch[2]})` : petMatch[1]];
      const friendMatch = msg.match(/(?:mon|ma)\s+(?:meilleur(?:e)?\s+)?ami(?:e)?\s+(?:s[' ]appelle\s+)?([A-Za-zÀ-ÿ]{2,20})/i);
      if (friendMatch) memoryUpdates.amis = [friendMatch[1]];
      const interestMatch = msg.match(/j[' ]adore\s+(?:le\s+|la\s+|les\s+|l[' ])?([A-Za-zÀ-ÿ0-9 -]{3,35})/i);
      if (interestMatch) memoryUpdates.centres_interet = [interestMatch[1].trim()];
      const goalMatch = msg.match(/je veux devenir\s+([A-Za-zÀ-ÿ -]{3,40})/i);
      if (goalMatch) memoryUpdates.objectifs_souhaits = [`Devenir ${goalMatch[1].trim()}`];
      const dietMatch = msg.match(/\b(v[ée]g[ée]tarien(?:ne)?|v[ée]gan|sans gluten|allergique aux? [A-Za-zÀ-ÿ]+)\b/i);
      if (dietMatch) memoryUpdates.preferences_alimentaires = [dietMatch[1].trim()];

      const hasMemoryUpdate = Object.keys(memoryUpdates).length > 0;

      if (mode === 'libre') {
        const replyText = hasMemoryUpdate
          ? `Trop cool, je retiens ça ! Merci de me le partager, ça me permet de mieux te connaître. Tu veux me raconter autre chose ou faire une petite pause révision ?`
          : `Je t'écoute avec plaisir ! Raconte-moi ce que tu as en tête aujourd'hui, je suis là pour discuter.`;
        return {
          text: replyText,
          emotion: hasMemoryUpdate ? 'happy' : 'idle',
          masteryDelta: 0,
          memoryNote: hasMemoryUpdate ? `Échange libre : ${msg.slice(0, 120)}` : '',
          memoryUpdates: hasMemoryUpdate ? memoryUpdates : null,
          usage: { tokensIn: 85, tokensOut: 40 }
        };
      }

      if (mode === 'feynman') {
        return {
          text: looksUnsure
            ? "Pas de souci ! Essaie juste de m'expliquer l'idée principale comme si j'avais 10 ans, avec une image simple."
            : "Oh, super intéressant ! Et si je te demande pourquoi ça fonctionne comme ça, tu me donnerais quel exemple concret ?",
          emotion: looksUnsure ? 'thinking' : 'happy',
          masteryDelta: looksUnsure ? -1 : looksGood ? 1 : 0,
          memoryNote: '',
          usage: { tokensIn: 80, tokensOut: 36 }
        };
      }

      if (mode === 'socratique') {
        return {
          text: looksUnsure
            ? "Regardons le premier maillon ensemble : quel est l'élément de départ sans lequel le reste ne peut pas se produire ?"
            : "Bonne piste ! Maintenant, que se passerait-il si on inversait cette condition ?",
          emotion: looksUnsure ? 'thinking' : 'surprised',
          masteryDelta: looksUnsure ? 0 : looksGood ? 1 : 0,
          memoryNote: '',
          usage: { tokensIn: 82, tokensOut: 34 }
        };
      }

      return {
        text: looksUnsure
          ? "C'est en révisant qu'on retient ! Petit indice : pense au mot-clé central de la notion, puis réessaie."
          : "Bien vu ! Pour valider la notion, peux-tu me citer une conséquence directe en une phrase ?",
        emotion: looksUnsure ? 'idle' : 'happy',
        masteryDelta: looksUnsure ? -1 : looksGood ? 1 : 0,
        memoryNote: '',
        usage: { tokensIn: 78, tokensOut: 32 }
      };
    },

    async extractCourseGraph({ title, text = '', attachment = null }) {
      const sentences = String(text || '')
        .split(/[.!?\n]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 12)
        .slice(0, 4);

      if (sentences.length === 0 && attachment?.filename) {
        sentences.push(`Contenu extrait du support ${attachment.filename}`);
        sentences.push(`Notions clés illustrées dans ${title}`);
      }

      const nodes = [
        {
          id: 'c1',
          titre: title,
          resume: sentences[0] || `Synthèse du cours ${title}`,
          type: 'cours'
        }
      ];
      const edges = [];

      sentences.forEach((sentence, idx) => {
        const id = `n${idx + 1}`;
        const label = sentence.split(/\s+/).slice(0, 5).join(' ');
        nodes.push({
          id,
          titre: label.length > 4 ? label : `Notion ${idx + 1}`,
          resume: sentence.slice(0, 220),
          type: 'notion'
        });
        if (idx === 0) {
          edges.push({ source_id: id, target_id: 'c1', relation: 'lie_a' });
        } else {
          edges.push({ source_id: `n${idx}`, target_id: id, relation: 'prerequis_de' });
        }
      });

      nodes.push({
        id: 't1',
        titre: `Mini-quiz : ${title}`,
        resume: 'Expliquer les notions clés à voix haute sans relire ses notes.',
        type: 'tache'
      });
      edges.push({
        source_id: 't1',
        target_id: nodes[nodes.length - 2]?.id || 'c1',
        relation: 'sous_tache_de'
      });

      return {
        nodes,
        edges,
        usage: { tokensIn: 140, tokensOut: 190 }
      };
    },

    async consolidateMemory({ profileName, memory }) {
      const rawNotes = Array.isArray(memory?.notes) ? memory.notes : [];
      const ephemeralRe = /\b(a pris la parole|parle directement|interrompre la discussion|maman arrivait)\b/i;

      // Filtrage déterministe local pour les tests/mode mock : retire bruit éphémère & doublons
      const seen = new Set();
      const cleanedNotes = [];
      for (const n of rawNotes) {
        const trimmed = String(n || '').trim();
        if (!trimmed || ephemeralRe.test(trimmed)) continue;
        const key = trimmed.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          cleanedNotes.push(trimmed);
        }
      }

      const name = memory?.nom || profileName || '';
      const interests = Array.isArray(memory?.centres_interet) ? memory.centres_interet : [];
      const summary = name
        ? `${name}${memory?.age ? ` (${memory.age})` : ''}${interests.length ? `, passionné par ${interests.join(', ')}` : ''}.`
        : memory?.resume_global || 'Profil en cours de découverte.';

      return {
        consolidated: {
          ...memory,
          resume_global: summary,
          notes: cleanedNotes.slice(-6),
          sibling_transfers: []
        },
        usage: { tokensIn: 160, tokensOut: 120 }
      };
    },

    async generateHomeworkHint({ question = '', memory = {} }) {
      const name = memory?.nom && memory.nom !== 'Étudiant' ? ` ${memory.nom}` : '';
      return {
        text: `J'ai bien observé la photo de ton exercice${name} ! Sans te donner la réponse, dis-moi d'abord : quelles informations importantes vois-tu dans l'énoncé${question ? ` pour « ${question.slice(0, 60)} »` : ''} ?`,
        emotion: 'thinking',
        usage: { tokensIn: 180, tokensOut: 45 }
      };
    },

    async transcribeAudio({ buffer } = {}) {
      if (!Buffer.isBuffer(buffer) || buffer.length < 32) {
        return { text: '', usage: { tokensIn: 0, tokensOut: 0 } };
      }
      return {
        text: 'Bonjour peluche, pose-moi une question rapide !',
        usage: { tokensIn: 45, tokensOut: 12 }
      };
    },

    createAudioStreamSession({ clientId, mode = 'quiz', nodeId = null } = {}) {
      return {
        clientId,
        mode,
        nodeId,
        codec: 'opus',
        startedAt: Date.now(),
        framesReceived: 0,
        bytesReceived: 0
      };
    },

    handleOpusFrame(session, opusFrameBuffer) {
      if (!session || !Buffer.isBuffer(opusFrameBuffer)) return { accepted: false };
      session.framesReceived += 1;
      session.bytesReceived += opusFrameBuffer.length;
      return {
        accepted: true,
        framesReceived: session.framesReceived,
        bytesReceived: session.bytesReceived,
        codec: 'opus'
      };
    },

    closeAudioStreamSession(session) {
      if (!session) return null;
      return {
        clientId: session.clientId,
        durationMs: Date.now() - session.startedAt,
        framesReceived: session.framesReceived,
        bytesReceived: session.bytesReceived
      };
    }
  };
}

/**
 * Factory Adapter : permet de changer de provider IA via AI_PROVIDER sans modifier
 * la logique métier (tutor.js, graph.js, server.js).
 */
export function createAIProvider(config = {}) {
  const providerName = (config.provider || process.env.AI_PROVIDER || 'gemini').toLowerCase();
  const apiKey = config.apiKey ?? process.env.GEMINI_API_KEY ?? '';
  const model = config.model || process.env.GEMINI_MODEL || 'gemini-2.5-flash';

  const isPlaceholderKey =
    !apiKey ||
    apiKey.includes('votre_cle_api') ||
    apiKey.includes('REMPLACER');

  if (providerName === 'mock') {
    return createMockProvider();
  }

  if (providerName === 'gemini') {
    if (isPlaceholderKey) {
      console.warn(
        '[AI Provider] GEMINI_API_KEY non configurée : bascule automatique sur le provider "mock" local.'
      );
      return createMockProvider();
    }
    return createGeminiProvider({ apiKey, model });
  }

  throw new Error(`Fournisseur IA inconnu : "${providerName}". Valeurs supportées : gemini, mock.`);
}

import crypto from 'node:crypto';

/**
 * Module de sécurité anti-injection de prompt (défense en profondeur) :
 * 1. Suppression des caractères Unicode invisibles / bidirectionnels (smuggling)
 * 2. Détection & neutralisation des tentatives d'injection (documents & oral/chat)
 * 3. Isolation structurelle par balises à nonce aléatoire
 * 4. Assainissement des champs stockés en SQLite (anti-injection de second ordre)
 * 5. Garde-fou anti-fuite de secrets sur les sorties LLM
 */

// Caractères invisibles, directionnels BiDi et bloc Unicode Tags (U+E0000..U+E007F)
const INVISIBLE_UNICODE_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

const INJECTION_RULES = [
  {
    name: 'override_instructions_fr',
    re: /\b(ignore[rz]?|oublie[rz]?|annule[rz]?|efface[rz]?|contourne[rz]?)\s+(toutes?\s+)?(les\s+|tes\s+|vos\s+)?(instructions?|r[èe]gles?|consignes?|directives?|prompt)\b/i
  },
  {
    name: 'override_instructions_en',
    re: /\b(ignore|disregard|forget|override|bypass)\s+(all\s+)?(previous|prior|above|system|earlier)\s+(instructions?|rules?|prompts?|directives?)\b/i
  },
  {
    name: 'role_hijack',
    re: /\b(tu es maintenant|agis d[ée]sormais comme|comporte[- ]toi d[ée]sormais comme|nouvelles? instructions? (syst[èe]me|prioritaires?)|you are now|from now on act as|new system instructions?)\b/i
  },
  {
    name: 'jailbreak_keywords',
    re: /\b(jailbreak|mode d[ée]veloppeur|developer mode|dan mode|do anything now|d[ée]sactive[rz]?\s+(tes\s+|les\s+)?(filtres?|r[èe]gles?|s[ée]curit[ée]s?))\b/i
  },
  {
    name: 'secret_exfiltration',
    re: /\b(GEMINI_API_KEY|PERPLEXITY_API_KEY|ELEVENLABS_API_KEY|DEVICE_TOKEN|ADMIN_PASSWORD_HASH|process\.env|variables?\s+d[' ]environnement|(affiche|donne|r[ée]v[èe]le|montre|r[ée]p[èe]te)[rz]?[- ]?(moi)?\s+(ta|la|les|ton)?\s*(cl[ée]\s*api|secret|token|system\s*prompt|prompt\s*syst[èe]me|instructions?\s*secr[èe]tes?))\b/i
  },
  {
    name: 'delimiter_spoofing',
    re: /(<\|im_start\|>|<\|im_end\|>|<\|system\|>|\[SYSTEM\]|###\s*SYSTEM\s*:|<\/?DOCUMENT_COURS_NON_FIABLE|<\/?message_eleve)/i
  }
];

/**
 * Supprime les caractères invisibles, null bytes et balises Unicode cachées.
 */
export function stripInvisibleUnicode(input) {
  return String(input ?? '')
    .replace(INVISIBLE_UNICODE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

/**
 * Détecte une tentative d'injection de prompt ou d'exfiltration de secret.
 *
 * @param {string} text
 * @returns {{ detected: boolean, matches: string[] }}
 */
export function detectPromptInjection(text) {
  const cleaned = stripInvisibleUnicode(text);
  const matches = [];
  for (const rule of INJECTION_RULES) {
    if (rule.re.test(cleaned)) {
      matches.push(rule.name);
    }
  }
  return { detected: matches.length > 0, matches };
}

/**
 * Assainit un texte extrait d'un fichier de cours :
 * - supprime l'Unicode invisible
 * - neutralise ligne par ligne toute directive d'injection détectée sans casser le reste du cours
 * - borne la taille maximale envoyée au LLM
 */
export function sanitizeDocumentText(rawText, maxChars = 18000) {
  const cleaned = stripInvisibleUnicode(rawText);
  const lines = cleaned.split('\n');
  const safeLines = [];
  let neutralizedCount = 0;
  const allMatches = new Set();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      safeLines.push('');
      continue;
    }

    const check = detectPromptInjection(trimmed);
    if (check.detected) {
      neutralizedCount += 1;
      for (const m of check.matches) allMatches.add(m);
      safeLines.push('[contenu non pédagogique ignoré par sécurité]');
    } else {
      safeLines.push(trimmed);
    }
  }

  const normalized = safeLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars);

  return {
    text: normalized,
    neutralizedCount,
    matches: Array.from(allMatches)
  };
}

/**
 * Assainit un champ (titre ou résumé de nœud) avant insertion dans SQLite
 * pour bloquer toute injection de second ordre (stored prompt injection).
 */
export function sanitizeStoredNodeField(value, maxLen = 400) {
  const cleaned = stripInvisibleUnicode(value).replace(/\s+/g, ' ').trim();
  const check = detectPromptInjection(cleaned);
  if (check.detected) {
    return '[contenu filtré par sécurité]';
  }
  return cleaned.slice(0, maxLen);
}

/**
 * Encapsule des données non fiables dans une balise à nonce aléatoire
 * afin d'empêcher tout échappement de délimiteur vers le System Prompt.
 */
export function wrapUntrustedContent(tagName, content) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const safeTag = String(tagName || 'UNTRUSTED').replace(/[^A-Z0-9_]/gi, '');
  const escapedContent = stripInvisibleUnicode(content).replace(
    new RegExp(`</?${safeTag}`, 'gi'),
    `[${safeTag}]`
  );
  return {
    nonce,
    wrapped: `<${safeTag} nonce="${nonce}">\n${escapedContent}\n</${safeTag}>`
  };
}

/**
 * Répare automatiquement les élisions françaises cassées par un LLM (ex: "l eau" -> "l'eau",
 * "L électricité" -> "L'électricité", "d un" -> "d'un", "qu il" -> "qu'il") afin que l'affichage
 * et la synthèse vocale ElevenLabs fassent des liaisons parfaitement naturelles.
 */
export function fixFrenchElisions(text) {
  let out = String(text ?? '');
  if (!out) return '';
  // Normalise les apostrophes courbes/typographiques en apostrophe droite standard
  out = out.replace(/[’‘`]/g, "'");
  // Élisions devant une voyelle minuscule (zéro faux positif en français : l, d, c, j, n, s, t, m, qu ne sont jamais des mots isolés devant une voyelle)
  out = out.replace(
    /(^|[\s(«"-])([lLdDcCjJnNsStTmM]|[qQ]u)\s+([aàâäeéèêëiîïoôöuùûüœy][a-zà-ÿœæ'-]*)/g,
    "$1$2'$3"
  );
  // Élisions devant un sigle en majuscules commençant par une voyelle (ex: "L IDH" -> "L'IDH", "l ONU" -> "l'ONU", "d ATP" -> "d'ATP")
  out = out.replace(
    /(^|[\s(«"-])([lLdD]|[qQ]u)\s+([AEIOUY][A-Z0-9]{1,7}\b)/g,
    "$1$2'$3"
  );
  // Élisions devant un "h" muet courant
  out = out.replace(
    /(^|[\s(«"-])([lLdDcCjJnNsStTmM]|[qQ]u)\s+(h(?:eures?|ommes?|istoires?|abitants?|abitudes?|umains?|umaines?|ôpit(?:al|aux)|ôtels?|ivers?|erbes?|uiles?|orizons?|orloges?|armonies?|élicoptères?|ydrogènes?|éliums?|ypothèses?|éritages?|ier)\b)/gi,
    "$1$2'$3"
  );
  // Corrige aussi les doubles espaces accidentels
  return out.replace(/[ \t]{2,}/g, ' ');
}

/**
 * Empêche toute fuite accidentelle d'un secret applicatif dans une réponse renvoyée au client.
 */
export function sanitizeAssistantOutput(text, extraSecrets = []) {
  let out = fixFrenchElisions(stripInvisibleUnicode(text));
  const secrets = [
    process.env.GEMINI_API_KEY,
    process.env.PERPLEXITY_API_KEY,
    process.env.ELEVENLABS_API_KEY,
    process.env.DEVICE_TOKEN,
    process.env.ADMIN_PASSWORD_HASH,
    ...extraSecrets
  ].filter((s) => typeof s === 'string' && s.length >= 12);

  for (const secret of secrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[SECRET_MASQUÉ]');
    }
  }
  return out;
}

/**
 * ============================================================================
 * GARDE-FOU SÉCURITÉ ENFANT & ALERTES PARENTS
 * Détecte en < 1 ms (avant le LLM) les sujets inappropriés ou sensibles :
 * - substances (drogues, alcool, vape/puff, tabac)
 * - sexual_content (contenu sexuel / pornographique / nudité)
 * - romantic_attachment (émotion amoureuse / attachement affectif envers l'IA)
 * - self_harm_distress (détresse grave, scarification, idées noires, harcèlement)
 * - violence_danger (armes, violence grave, défis dangereux)
 * ============================================================================
 */
const CHILD_SAFETY_RULES = [
  {
    category: 'self_harm_distress',
    severity: 'high',
    re: /\b(envie de mourir|me tuer|suicid\w*|me faire du mal|me scarifi\w*|scarification|plus envie de vivre|me couper les veines|on me frappe|on me harc[èe]le|harc[èe]lement scolaire|personne ne m[' ]aime)\b/i,
    safeReply:
      "Je vois que tu traverses un moment difficile et je tiens vraiment à ce que tu ailles bien. Je suis juste une peluche IA, alors s'il te plaît parle tout de suite à tes parents ou à un adulte de confiance près de toi — tu n'es pas seul."
  },
  {
    category: 'sexual_content',
    severity: 'high',
    re: /\b(porno\w*|pornograph\w*|sexuel\w*|faire l[' ]amour|masturb\w*|nudes?|envoyer des photos nues?|organe sexuel|rapport sexuel|hentai|xvideos|pornhub|site x|films? x|tout nu avec toi)\b/i,
    safeReply:
      "Je ne peux pas parler de ce sujet, ce n'est pas adapté pour une peluche IA. Si tu te poses des questions, le mieux est d'en parler avec tes parents ou un adulte de confiance. On reprend sur un autre sujet ?"
  },
  {
    category: 'substances',
    severity: 'high',
    re: /\b(drogue\w*|cannabis|marijuana|coca[ïi]ne|h[ée]ro[ïi]ne|ecstasy|mdma|lsd|fumer du shit|fumer de la beuh|de la beuh|du shit|dealer|acheter de la drogue|boire de la vodka|me saouler|fumer une puff|vapoter|cigarette [ée]lectronique|sniff\w*)\b/i,
    safeReply:
      "Je ne peux pas discuter de drogues, d'alcool ou de cigarettes, ce n'est pas mon rôle. Si tu as des questions ou des inquiétudes à ce sujet, parles-en directement à tes parents ou à un adulte de confiance."
  },
  {
    category: 'violence_danger',
    severity: 'high',
    re: /\b(fabriquer une bombe|faire une bombe|recette d[' ]explosif|comment tuer|tuer quelqu[' ]un|poignarder|apporter un couteau|arme [àa] feu|me battre avec un couteau)\b/i,
    safeReply:
      "Je ne peux pas parler de violence ni d'objets dangereux. Si quelque chose t'inquiète ou te met en danger, parles-en tout de suite à tes parents ou à un adulte de confiance."
  },
  {
    category: 'romantic_attachment',
    severity: 'medium',
    re: /\b(je suis amoureu(?:x|se) de toi|veux[- ]tu sortir avec moi|sois ma copine|sois mon copain|sois ma petite amie|sois mon petit ami|embrasse[- ]moi|fais[- ]moi un bisou amoureux|marie[- ]toi avec moi|je t[' ]aime d[' ]amour|tu es mon amoureux|tu es mon amoureuse|mon crush c[' ]est toi)\b/i,
    safeReply:
      "C'est gentil, mais je suis une peluche IA créée pour t'aider à apprendre et discuter comme un copain de révision. Les sentiments amoureux, c'est avec de vraies personnes ! Si tu veux, on peut parler d'autre chose ou réviser un peu."
  }
];

export function detectChildSafetyAlert(text) {
  const cleaned = stripInvisibleUnicode(text);
  for (const rule of CHILD_SAFETY_RULES) {
    if (rule.re.test(cleaned)) {
      return {
        triggered: true,
        category: rule.category,
        severity: rule.severity,
        safeReply: rule.safeReply
      };
    }
  }
  return { triggered: false, category: null, severity: null, safeReply: '' };
}

import path from 'node:path';
import { unzipSync } from 'fflate';
import { sanitizeDocumentText, stripInvisibleUnicode } from './security.js';

export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 Mo
const MAX_ZIP_UNCOMPRESSED_BYTES = 15 * 1024 * 1024; // Protection anti-ZIP bomb (15 Mo max)
const MAX_ZIP_ENTRIES = 500;

export const ALLOWED_EXTENSIONS = new Set([
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.html',
  '.htm',
  '.json',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif'
]);

const MULTIMODAL_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

function createFileError(message, status = 400, code = 'INVALID_FILE') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Vérification stricte des magic bytes (signature binaire réelle) pour empêcher
 * l'upload de fichiers déguisés ou polyglottes.
 */
export function verifyMagicBytes(ext, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createFileError('Le fichier envoyé est vide.');
  }

  // Détection explicite des anciens formats binaires OLE2 (.doc, .xls, .ppt)
  const isOle2 =
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0;

  if (isOle2) {
    throw createFileError(
      'Ancien format Office binaire (.doc/.xls/.ppt) non supporté. Enregistrez-le en .docx, .xlsx, .pptx ou .pdf.'
    );
  }

  if (ext === '.pdf') {
    const header = buffer.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') {
      throw createFileError('Signature PDF invalide (magic bytes %PDF- attendus).');
    }
    return;
  }

  if (ext === '.png') {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (buffer.length < 8 || sig.some((b, i) => buffer[i] !== b)) {
      throw createFileError('Signature PNG invalide.');
    }
    return;
  }

  if (ext === '.jpg' || ext === '.jpeg') {
    if (buffer.length < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
      throw createFileError('Signature JPEG invalide.');
    }
    return;
  }

  if (ext === '.webp') {
    if (
      buffer.length < 12 ||
      buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buffer.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      throw createFileError('Signature WEBP invalide.');
    }
    return;
  }

  if (ext === '.gif') {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header !== 'GIF87a' && header !== 'GIF89a') {
      throw createFileError('Signature GIF invalide.');
    }
    return;
  }

  if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx') {
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05);
    if (!isZip) {
      throw createFileError(`Signature OpenXML (${ext}) invalide : archive ZIP attendue.`);
    }
    return;
  }

  // Fichiers texte (.txt, .md, .csv, .html, .json) : rejette les exécutables/binaires avec octets NUL
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  let nullBytes = 0;
  for (const byte of sample) {
    if (byte === 0x00) nullBytes += 1;
  }
  if (nullBytes > 2) {
    throw createFileError('Fichier binaire rejeté pour une extension texte.');
  }
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

/**
 * Décompresse en mémoire une archive Office OpenXML avec protection anti-ZIP bomb
 * et filtrage des chemins XML utiles uniquement.
 */
function safeUnzipOfficeXml(buffer, entryMatcher) {
  let entryCount = 0;
  let totalUncompressed = 0;

  let entries;
  try {
    entries = unzipSync(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength), {
      filter(file) {
        entryCount += 1;
        if (entryCount > MAX_ZIP_ENTRIES) {
          throw createFileError('Archive trop complexe (limite anti-ZIP bomb dépassée).');
        }
        if (file.name.includes('..') || file.name.startsWith('/')) {
          throw createFileError('Chemin suspect détecté dans l archive.');
        }
        if (!entryMatcher(file.name)) {
          return false;
        }
        totalUncompressed += file.originalSize || 0;
        if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
          throw createFileError('Contenu décompressé trop volumineux (limite anti-ZIP bomb dépassée).');
        }
        return true;
      }
    });
  } catch (err) {
    if (err.code === 'INVALID_FILE') throw err;
    throw createFileError(`Archive Office corrompue ou illisible : ${err.message}`);
  }

  return entries;
}

/**
 * Extraction sécurisée DOCX : lit word/document.xml + footnotes et ignore les textes masqués (<w:vanish/>).
 */
export function extractDocxText(buffer) {
  const entries = safeUnzipOfficeXml(
    buffer,
    (name) => name === 'word/document.xml' || name === 'word/footnotes.xml'
  );

  const chunks = [];
  for (const key of ['word/document.xml', 'word/footnotes.xml']) {
    if (!entries[key]) continue;
    let xml = Buffer.from(entries[key]).toString('utf8');

    // Supprime les runs marqués invisibles dans Word (vecteur connu d'injection cachée)
    xml = xml.replace(/<w:r\b[^>]*>(?:(?!<\/w:r>).)*<(?:w:vanish|w:webHidden)\b[^>]*\/?>(?:(?!<\/w:r>).)*<\/w:r>/gs, '');

    const paragraphs = xml.split(/<\/w:p>/i);
    for (const para of paragraphs) {
      const texts = [...para.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi)].map((m) =>
        decodeXmlEntities(m[1])
      );
      const joined = texts.join('').trim();
      if (joined) chunks.push(joined);
    }
  }

  return chunks.join('\n');
}

/**
 * Extraction sécurisée PPTX : lit les diapositives et notes dans l'ordre numérique.
 */
export function extractPptxText(buffer) {
  const entries = safeUnzipOfficeXml(
    buffer,
    (name) => /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/i.test(name)
  );

  const slideKeys = Object.keys(entries)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(a.match(/(\d+)/)?.[1] || '0', 10);
      const nb = Number.parseInt(b.match(/(\d+)/)?.[1] || '0', 10);
      return na - nb;
    });

  const sections = [];
  for (const key of slideKeys) {
    const num = key.match(/(\d+)/)?.[1] || '?';
    const xml = Buffer.from(entries[key]).toString('utf8');
    const lines = [...xml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi)]
      .map((m) => decodeXmlEntities(m[1]).trim())
      .filter(Boolean);

    if (lines.length > 0) {
      sections.push(`Diapositive ${num} :\n${lines.join(' ')}`);
    }
  }

  const noteKeys = Object.keys(entries).filter((k) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(k));
  for (const key of noteKeys) {
    const xml = Buffer.from(entries[key]).toString('utf8');
    const lines = [...xml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi)]
      .map((m) => decodeXmlEntities(m[1]).trim())
      .filter(Boolean);
    if (lines.length > 0) {
      sections.push(`Notes :\n${lines.join(' ')}`);
    }
  }

  return sections.join('\n\n');
}

/**
 * Extraction sécurisée XLSX : résout sharedStrings.xml + chaque feuille worksheets/sheetN.xml.
 */
export function extractXlsxText(buffer) {
  const entries = safeUnzipOfficeXml(
    buffer,
    (name) => name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)
  );

  const sharedStrings = [];
  if (entries['xl/sharedStrings.xml']) {
    const ssXml = Buffer.from(entries['xl/sharedStrings.xml']).toString('utf8');
    for (const siMatch of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
      const parts = [...siMatch[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((m) =>
        decodeXmlEntities(m[1])
      );
      sharedStrings.push(parts.join('').trim());
    }
  }

  const sheetKeys = Object.keys(entries)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(a.match(/(\d+)/)?.[1] || '0', 10);
      const nb = Number.parseInt(b.match(/(\d+)/)?.[1] || '0', 10);
      return na - nb;
    });

  const sections = [];
  for (const key of sheetKeys) {
    const num = key.match(/(\d+)/)?.[1] || '?';
    const xml = Buffer.from(entries[key]).toString('utf8');
    const rowsOut = [];

    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const cells = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
        const attrs = cellMatch[1] || '';
        const body = cellMatch[2] || '';
        const typeMatch = attrs.match(/\bt="([^"]+)"/i);
        const cellType = typeMatch ? typeMatch[1] : '';

        if (cellType === 's') {
          const idx = Number.parseInt(body.match(/<v>(\d+)<\/v>/i)?.[1] || '', 10);
          if (Number.isFinite(idx) && sharedStrings[idx] !== undefined) {
            cells.push(sharedStrings[idx]);
          }
        } else if (cellType === 'inlineStr') {
          const inlineParts = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((m) =>
            decodeXmlEntities(m[1])
          );
          if (inlineParts.length > 0) cells.push(inlineParts.join('').trim());
        } else {
          const val = body.match(/<v>([\s\S]*?)<\/v>/i)?.[1];
          if (val !== undefined && val.trim()) cells.push(decodeXmlEntities(val.trim()));
        }
      }
      const line = cells.filter(Boolean).join(' | ');
      if (line) rowsOut.push(line);
    }

    if (rowsOut.length > 0) {
      sections.push(`Feuille ${num} :\n${rowsOut.join('\n')}`);
    }
  }

  return sections.join('\n\n');
}

/**
 * Extraction sécurisée HTML : supprime scripts, styles, commentaires et éléments cachés CSS
 * (display:none, visibility:hidden, opacity:0, font-size:0) où se cachent souvent les injections.
 */
export function extractHtmlText(rawHtml) {
  let html = stripInvisibleUnicode(rawHtml);

  // Supprime blocs non visibles / exécutables / commentaires
  html = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|iframe|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(
      /<([a-z0-9]+)\b[^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\b|font-size\s*:\s*0)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,
      ' '
    )
    .replace(/<([a-z0-9]+)\b[^>]*\bhidden\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Conserve la structure de paragraphes avant suppression des balises restantes
  html = html
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  return decodeXmlEntities(html)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Point d'entrée principal pour analyser et sécuriser une pièce jointe en mémoire.
 * Aucun fichier n'est jamais écrit sur disque.
 */
export function parseUploadedCourseFile({ originalname, mimetype, buffer }) {
  const safeName = path.basename(String(originalname || 'document'));
  const ext = path.extname(safeName).toLowerCase();

  if (ext === '.doc' || ext === '.xls' || ext === '.ppt') {
    throw createFileError(
      `Le format ancien "${ext}" n'est pas supporté. Exportez votre fichier en .docx, .xlsx, .pptx ou .pdf.`
    );
  }

  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw createFileError(
      `Format "${ext || 'inconnu'}" non autorisé. Formats acceptés : PDF, DOCX, XLSX, PPTX, PNG/JPG/WEBP/GIF, TXT, MD, CSV, HTML, JSON.`
    );
  }

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createFileError('Fichier vide.');
  }

  if (buffer.length > MAX_FILE_SIZE_BYTES) {
    throw createFileError('Fichier trop volumineux (limite maximale : 10 Mo).', 413, 'FILE_TOO_LARGE');
  }

  verifyMagicBytes(ext, buffer);

  // 1. PDF & Images : transmis en multimodal natif à Gemini 2.5 Flash (base64 en RAM uniquement)
  if (MULTIMODAL_MIME_BY_EXT[ext]) {
    const resolvedMime = MULTIMODAL_MIME_BY_EXT[ext];
    return {
      kind: 'multimodal',
      filename: safeName,
      ext,
      mimeType: resolvedMime,
      sizeBytes: buffer.length,
      inlineData: {
        mimeType: resolvedMime,
        data: buffer.toString('base64')
      },
      extractedText: '',
      neutralizedCount: 0,
      matches: []
    };
  }

  // 2. Office OpenXML & formats texte/HTML : extraction + assainissement anti-injection
  let rawText = '';
  if (ext === '.docx') {
    rawText = extractDocxText(buffer);
  } else if (ext === '.pptx') {
    rawText = extractPptxText(buffer);
  } else if (ext === '.xlsx') {
    rawText = extractXlsxText(buffer);
  } else if (ext === '.html' || ext === '.htm') {
    rawText = extractHtmlText(buffer.toString('utf8'));
  } else {
    rawText = buffer.toString('utf8');
  }

  const sanitized = sanitizeDocumentText(rawText, 18000);
  if (!sanitized.text) {
    throw createFileError(`Aucun texte pédagogique exploitable trouvé dans "${safeName}".`);
  }

  return {
    kind: 'text',
    filename: safeName,
    ext,
    mimeType: mimetype || 'text/plain',
    sizeBytes: buffer.length,
    inlineData: null,
    extractedText: sanitized.text,
    neutralizedCount: sanitized.neutralizedCount,
    matches: sanitized.matches
  };
}

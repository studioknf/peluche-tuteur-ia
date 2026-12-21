/**
 * Service de suivi et de blocage du quota journalier (table usage_logs).
 * Garantit la maîtrise des coûts API en bloquant au-delà de DAILY_MAX_REQUESTS.
 */

export function getDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function getDailyLimit(override) {
  const raw = override ?? process.env.DAILY_MAX_REQUESTS ?? 150;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 150;
}

/**
 * Retourne les statistiques d'utilisation et l'état du quota pour un jour donné.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {number} [maxRequests]
 * @param {string} [day]
 */
export function getDailyUsage(db, maxRequests, day = getDayKey()) {
  const limit = getDailyLimit(maxRequests);
  const row = db
    .prepare('SELECT day, requests, tokens_in, tokens_out FROM usage_logs WHERE day = ?')
    .get(day);

  const requests = row ? row.requests : 0;
  const tokensIn = row ? row.tokens_in : 0;
  const tokensOut = row ? row.tokens_out : 0;
  const remaining = Math.max(0, limit - requests);

  return {
    day,
    requests,
    tokensIn,
    tokensOut,
    limit,
    remaining,
    allowed: requests < limit
  };
}

/**
 * Enregistre de manière atomique une requête et les tokens consommés.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {{ requests?: number, tokensIn?: number, tokensOut?: number, day?: string }} stats
 */
export function recordUsage(
  db,
  { requests = 1, tokensIn = 0, tokensOut = 0, day = getDayKey() } = {}
) {
  const safeReq = Math.max(0, Math.trunc(Number(requests) || 0));
  const safeIn = Math.max(0, Math.trunc(Number(tokensIn) || 0));
  const safeOut = Math.max(0, Math.trunc(Number(tokensOut) || 0));

  db.prepare(`
    INSERT INTO usage_logs (day, requests, tokens_in, tokens_out)
    VALUES (@day, @requests, @tokensIn, @tokensOut)
    ON CONFLICT(day) DO UPDATE SET
      requests = requests + @requests,
      tokens_in = tokens_in + @tokensIn,
      tokens_out = tokens_out + @tokensOut
  `).run({
    day,
    requests: safeReq,
    tokensIn: safeIn,
    tokensOut: safeOut
  });

  return getDailyUsage(db, undefined, day);
}

/**
 * Vérifie le quota et lève une erreur typée si le plafond est atteint.
 */
export function assertDailyQuota(db, maxRequests, day = getDayKey()) {
  const usage = getDailyUsage(db, maxRequests, day);
  if (!usage.allowed) {
    const err = new Error(
      `Quota journalier atteint (${usage.requests}/${usage.limit} requêtes pour le ${usage.day}).`
    );
    err.code = 'DAILY_QUOTA_EXCEEDED';
    err.status = 429;
    err.usage = usage;
    throw err;
  }
  return usage;
}

/**
 * Middleware Express de blocage du quota journalier pour les routes consommant le LLM.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {{ maxRequests?: number }} [options]
 */
export function createUsageQuotaMiddleware(db, options = {}) {
  return function usageQuotaMiddleware(req, res, next) {
    const usage = getDailyUsage(db, options.maxRequests);
    res.setHeader('X-Daily-Quota-Limit', String(usage.limit));
    res.setHeader('X-Daily-Quota-Remaining', String(usage.remaining));

    if (!usage.allowed) {
      return res.status(429).json({
        error: 'DAILY_QUOTA_EXCEEDED',
        message: `Plafond journalier atteint (${usage.requests}/${usage.limit}). Réessayez demain.`,
        usage
      });
    }
    return next();
  };
}

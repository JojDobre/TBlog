/**
 * Rate limit middleware
 *
 *   loginLimiter  — prihlásenie, registrácia, reset hesla (len neúspešné pokusy)
 *   apiLimiter    — /api/* okrem merania bannerov
 *   trackLimiter  — meranie bannerov (/api/pulse, /api/banners/track)
 *   formLimiter   — verejné formuláre, ktoré spúšťajú odoslanie e-mailu
 *
 * Pozn.: Default store je in-memory, čo na single-instance setup stačí.
 * Pri škálovaní na viac inštancií treba spoločný store (napr. Redis).
 */

'use strict';

const rateLimit = require('express-rate-limit');
const config = require('../../../config');

const limits = config.security.rateLimit;

/** JSON pre /api a fetch volania, čitateľná stránka pre bežné formuláre. */
function tooMany(message) {
  return (req, res) => {
    res.status(429);
    if (req.originalUrl.startsWith('/api/') || req.xhr || !req.accepts('html')) {
      return res.json({ error: message });
    }
    return res.render('errors/429', { title: 'Príliš veľa pokusov', message, metaRobots: 'noindex' });
  };
}

const build = (windowMs, limit, message, extra = {}) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: tooMany(message),
    ...extra,
  });

const loginLimiter = build(
  limits.loginWindowMs,
  limits.loginMaxPerWindow,
  'Príliš veľa neúspešných pokusov. Skús to znova o 15 minút.',
  { skipSuccessfulRequests: true }
);

const apiLimiter = build(
  limits.apiWindowMs,
  limits.apiMaxPerWindow,
  'Príliš veľa požiadaviek. Skús to znova o chvíľu.',
  { skip: (req) => /^\/(pulse|banners\/track)(\/|$)/.test(req.path) }
);

const trackLimiter = build(
  limits.apiWindowMs,
  limits.trackMaxPerWindow,
  'Príliš veľa požiadaviek. Skús to znova o chvíľu.'
);

const formLimiter = build(
  limits.formWindowMs,
  limits.formMaxPerWindow,
  'Príliš veľa pokusov. Skús to znova o hodinu.'
);

module.exports = { loginLimiter, apiLimiter, trackLimiter, formLimiter };

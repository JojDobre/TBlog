/**
 * Track-visit middleware
 *
 * Po odoslaní úspešnej odpovede zapíše návštevu verejnej stránky do
 * `page_visits`. Beží až pri udalosti 'finish', preto pozná stavový kód aj
 * článok/stránku, ktoré si route handler uložil do `res.locals.visit`.
 *
 * Skipuje:
 *   - non-GET metódy a chybové odpovede (404, 500…)
 *   - /admin/*, /api/*, /uploads/*, /health
 *   - adresy s jednorazovým tokenom (reset hesla, newsletter)
 *   - statické assety a botov (heuristicky podľa User-Agent)
 */

'use strict';

const db = require('../db');
const log = require('../logger');
const { hashRequestIp } = require('../utils/ip-hash');

// cesty, ktoré nikdy netrackujeme
const SKIP_PREFIXES = ['/admin', '/api', '/uploads', '/static', '/health', '/.well-known', '/reset-hesla', '/newsletter'];
const SKIP_EXACT = new Set(['/favicon.ico', '/robots.txt', '/sitemap.xml', '/rss']);

// Heuristika pre bot detekciu (rozšírime neskôr ak bude treba)
const BOT_RE =
  /bot|crawler|spider|crawling|slurp|facebookexternalhit|whatsapp|telegrambot|curl|axios|python|Go-http|req\/v|CMS-Checker|Bytespider|AhrefsBot|SemrushBot|DotBot|MJ12bot|YandexBot|PetalBot|Googlebot|Nexus 5X|HeadlessChrome/i;

function shouldSkip(req) {
  if (req.method !== 'GET') return true;
  if (SKIP_EXACT.has(req.path)) return true;
  for (const prefix of SKIP_PREFIXES) {
    if (req.path.startsWith(prefix + '/') || req.path === prefix) return true;
  }
  // súbory typu /something.css, /something.js — preskočiť
  if (/\.[a-z0-9]{1,5}$/i.test(req.path)) return true;

  const ua = req.headers['user-agent'] || '';
  if (!ua || ua.length < 20) return true; // prázdny alebo príliš krátky UA = bot
  if (BOT_RE.test(ua)) return true;

  return false;
}

module.exports = function trackVisit(req, res, next) {
  if (shouldSkip(req)) return next();

  // cesta bez parametrov — inak má jedna stránka v štatistikách desiatky riadkov
  const path = req.path.slice(0, 191);

  res.on('finish', () => {
    if (res.statusCode >= 300) return;
    const visit = res.locals.visit || {};
    db('page_visits')
      .insert({
        path,
        article_id: visit.articleId || null,
        page_id: visit.pageId || null,
        user_id: req.user?.id || null,
        ip_hash: hashRequestIp(req),
        referer: (req.headers.referer || '').slice(0, 500) || null,
        user_agent_short: (req.headers['user-agent'] || '').slice(0, 120) || null,
      })
      .catch((err) => log.warn('track-visit insert failed', { err: err.message, path }));
  });

  next();
};

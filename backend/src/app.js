/**
 * Express app builder
 *
 * Oddelený od server.js (ktorý spúšťa HTTP listener) — testovať app
 * cez supertest sa potom dá bez bindovania portu.
 *
 * Poradie middleware je zámerné, NEMENIŤ bez rozmýšľania:
 *
 *   1. trust proxy
 *   2. view engine
 *   3. compression
 *   4. helmet (security headers)
 *   5. static files               — PRED session (inak každý CSS súbor = zápis do DB)
 *   6. body parsers (JSON, urlencoded)
 *   7. cookie-parser              — PRED session a CSRF
 *   8. session                    — PRED CSRF a attachUser
 *   9. morgan logging
 *   10. attachUser                — req.user, res.locals.user (PO session)
 *   11. setCsrfToken              — res.locals.csrfToken
 *   12. csrfProtection            — validácia POSTs (PO body parser, session)
 *   13. locals (appName, currentPath, isDev)
 *   14. track-visit
 *   15. routes
 *   16. 404 handler
 *   17. error handler             — finálny, MUSÍ mať 4 argumenty
 */

'use strict';

const express = require('express');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const morgan = require('morgan');
const db = require('./db');

const config = require('../../config');
const log = require('./logger');

const buildSecurity = require('./middleware/security');
const buildSession = require('./middleware/session');
const { attachUser } = require('./middleware/auth');
const { setCsrfToken, csrfProtection } = require('./middleware/csrf');
const trackVisit = require('./middleware/track-visit');
const notFoundHandler = require('./middleware/not-found');
const errorHandler = require('./middleware/error-handler');
const routes = require('./routes');
const siteSettings = require('./utils/settings');
const pageMenu = require('./utils/page-menu');
const turnstile = require('./utils/turnstile');
const { buildTheme } = require('./utils/theme');

const UPLOADS_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; sandbox";

const STATELESS_PATHS = new Set(['/health', '/robots.txt', '/sitemap.xml', '/rss']);
const unlessStateless = (middleware) => (req, res, next) =>
  STATELESS_PATHS.has(req.path) ? next() : middleware(req, res, next);

function createApp() {
  const app = express();

  // 1. Trust proxy
  if (config.app.trustProxy) {
    app.set('trust proxy', config.app.trustProxy);
  }

  // 2. View engine
  app.set('view engine', 'ejs');
  // renderBannerHtml pre banner-slot.ejs — fallback pre šablóny, ktoré partial nepokrýva
  app.locals.renderBannerHtml = require('./utils/block-renderer').renderBannerHtml;
  app.locals.plural = (n, one, few, many) =>
    `${n} ${Number(n) === 1 ? one : Number(n) >= 2 && Number(n) <= 4 ? few : many}`;
  app.locals.toDatetimeLocal = require('./utils/time').toDatetimeLocal;
  app.set('views', [config.paths.frontendViews, config.paths.adminViews]);

  // 3. Compression
  app.use(compression());

  // 4. Security headers
  app.use(buildSecurity());

  // 5. Static files — PRED session, aby načítanie CSS nezakladalo riadok v DB
  app.use(
    '/admin/static',
    express.static(config.paths.adminPublic, {
      maxAge: config.app.isProd ? '1d' : 0,
    })
  );
  app.use(
    '/uploads',
    (req, res, next) => {
      // Nahraný súbor sa nikdy nesmie správať ako stránka webu (SVG so skriptom)
      res.setHeader('Content-Security-Policy', UPLOADS_CSP);
      next();
    },
    express.static(config.paths.uploads, {
      maxAge: config.app.isProd ? '7d' : 0,
      immutable: config.app.isProd,
      fallthrough: true,
    })
  );
  app.use(
    express.static(config.paths.frontendPublic, {
      maxAge: config.app.isProd ? '1d' : 0,
    })
  );

  // 6. Body parsers (PRED CSRF — csrf-csrf číta token z req.body)
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  // 7. Cookies
  app.use(cookieParser());

  // 8. Session — strojové adresy ju nepotrebujú, inak každý robot založí riadok v DB
  app.use(unlessStateless(buildSession()));

  // 9. Request logging
  const morganFormat = config.app.isDev ? 'dev' : 'combined';
  app.use(
    morgan(morganFormat, {
      stream: {
        write: (line) => {
          const trimmed = line.trim();
          // jednorazové odkazy z e-mailov do logu nepatria
          const safe = trimmed.replace(
            /(\/(?:reset-hesla|newsletter\/(?:potvrdit|odhlasit))\/)[\w-]+/g,
            '$1***'
          );
          if (safe) log.debug(safe);
        },
      },
    })
  );

  // 10. Auth — načíta usera zo session
  app.use(unlessStateless(attachUser));

  // 11. CSRF token do res.locals (pre formuláre v šablónach)
  app.use(unlessStateless(setCsrfToken));

  // 12. CSRF validácia (POST/PUT/DELETE/PATCH)
  app.use(csrfProtection);

  // 13. Ostatné locals — appName, currentPath, isDev, headerPages, siteSettings
  // Po úprave stránky v administrácii sa menu načíta znova
  let _headerPagesVersion = -1;
  let _headerPagesCache = null;
  let _footerPagesCache = null;
  let _headerPagesCacheAt = 0;
  const HEADER_CACHE_TTL = 60000; // 60s

  app.use(async (req, res, next) => {
    // Load settings for all routes (including admin)
    const settings = await siteSettings.load();
    res.locals.siteSettings = settings;
    res.locals.siteTheme = buildTheme(settings);
    res.locals.appName = siteSettings.siteName(settings);
    res.locals.turnstileSiteKey = turnstile.isEnabled() ? config.turnstile.siteKey : null;
    res.locals.currentPath = req.path;
    res.locals.isDev = config.app.isDev;

    // Skip pre admin/api/static
    if (
      req.path.startsWith('/admin') ||
      req.path.startsWith('/api') ||
      req.path.startsWith('/uploads')
    ) {
      res.locals.headerPages = [];
      return next();
    }

    try {
      const now = Date.now();
      if (
        !_headerPagesCache ||
        _headerPagesVersion !== pageMenu.version() ||
        now - _headerPagesCacheAt > HEADER_CACHE_TTL
      ) {
        _headerPagesVersion = pageMenu.version();
        _headerPagesCache = await db('pages')
          .where('status', 'published')
          .where('show_in_header', true)
          .select('title', 'slug')
          .orderBy('display_order')
          .orderBy('title');
        _footerPagesCache = await db('pages')
          .where('status', 'published')
          .where('show_in_footer', true)
          .select('title', 'slug')
          .orderBy('display_order')
          .orderBy('title');
        _headerPagesCacheAt = now;
      }
      res.locals.headerPages = _headerPagesCache;
      res.locals.footerPages = _footerPagesCache || [];
    } catch (e) {
      res.locals.headerPages = [];
      res.locals.footerPages = [];
    }
    next();
  });

  // 14. Visit tracking
  app.use(trackVisit);

  // 15. Routes
  app.use(routes);

  // 16. 404 handler
  app.use(notFoundHandler);

  // 17. Error handler — MUSÍ mať 4 argumenty
  app.use(errorHandler);

  return app;
}

module.exports = createApp;

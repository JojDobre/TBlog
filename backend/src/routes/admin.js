/**
 * Admin routes
 *
 * Phase 2.1 — pridaný auth flow:
 *   GET  /admin                  — redirect na /admin/dashboard
 *   GET  /admin/login            — login form
 *   POST /admin/login            — overenie, set session, redirect
 *   POST /admin/logout           — destroy session, redirect na login
 *   GET  /admin/forgot           — ako obnoviť heslo redakčného účtu
 *
 * Po týchto rutoch nasleduje auth gate (requireAuth + requireRole), takže
 * všetko ďalšie (dashboard atď.) vyžaduje prihláseného admina alebo editora.
 */

'use strict';

const express = require('express');
const db = require('../db');
const log = require('../logger');

const auth = require('../utils/auth');
const { requireAuth, requireRole } = require('../middleware/auth');
const { generateToken } = require('../middleware/csrf');
const { loginLimiter } = require('../middleware/rate-limits');
const config = require('../../../config');
const bannerStatsUtil = require('../utils/banner-stats');
const { loadDashboardStats, fmt } = require('../utils/dashboard-stats');
const siteSettings = require('../utils/settings');
const { safeColor } = require('../utils/theme');
const loginFlow = require('../utils/login-flow');
const mailer = require('../utils/mailer');

const router = express.Router();

// =============================================================================
// LOGIN
// =============================================================================

router.get('/login', (req, res) => {
  // Ak je user už prihlásený a má prístup → rovno do dashboardu
  if (req.user && loginFlow.isStaff(req.user)) {
    return res.redirect(loginFlow.redirectAfterLogin(req.user, req.query.next));
  }

  res.render('admin/auth/login', {
    title: 'Prihlásenie',
    error: null,
    info: null,
    nickname: '',
    nextUrl: typeof req.query.next === 'string' ? req.query.next : '',
  });
});

router.post('/login', loginLimiter, async (req, res, next) => {
  const { nickname, password } = req.body;
  const nextUrl = req.body.next;

  try {
    const result = await auth.verifyCredentials(nickname, password);
    await auth.recordLoginAttempt({ identifier: nickname, success: result.ok });

    if (!result.ok) {
      const error =
        result.reason === 'banned'
          ? 'Tento účet je zablokovaný.'
          : 'Nesprávny nickname alebo heslo.';
      return res.status(401).render('admin/auth/login', {
        title: 'Prihlásenie',
        error,
        info: null,
        nickname: typeof nickname === 'string' ? nickname.slice(0, 64) : '',
        nextUrl: typeof nextUrl === 'string' ? nextUrl : '',
      });
    }

    // Len admin alebo editor sa môže prihlásiť do /admin/*
    if (result.user.role !== 'admin' && result.user.role !== 'editor') {
      return res.status(403).render('admin/auth/login', {
        title: 'Prihlásenie',
        error: 'Tento účet nemá prístup do administrácie.',
        info: null,
        nickname: '',
        nextUrl: '',
      });
    }

    return res.redirect(await loginFlow.afterPassword(req, result.user, nextUrl));
  } catch (err) {
    next(err);
  }
});

// =============================================================================
// LOGOUT
// =============================================================================

router.post('/logout', (req, res) => {
  const userId = req.user?.id;
  req.session.destroy((err) => {
    if (err) log.error('logout: session destroy failed', { err: err.message });
    res.clearCookie(config.session.name);
    if (userId) log.info('user logged out', { userId });
    res.redirect('/admin/login');
  });
});

// =============================================================================
// FORGOT PASSWORD
// Redakčné účty sa bezpečnostnou otázkou obnoviť nedajú. S e-mailovou službou
// slúži spoločný /forgot, bez nej stránka vypíše, čo robiť.
// =============================================================================

router.get('/forgot', (req, res) => {
  if (mailer.isEnabled()) return res.redirect('/forgot');
  return res.render('admin/auth/forgot', { title: 'Zabudnuté heslo' });
});

// =============================================================================
// AUTH GATE — všetko nižšie vyžaduje prihláseného admina alebo editora
// =============================================================================

router.use(requireAuth());
router.use(requireRole('admin', 'editor'));

// /admin → /admin/dashboard
router.get('/', (req, res) => {
  res.redirect('/admin/dashboard');
});

// =============================================================================
// DASHBOARD
// =============================================================================

router.get('/dashboard', async (req, res, next) => {
  try {
    const bannerStats = await bannerStatsUtil.getDashboardStats();
    const [articles, comments, media, visits24h] = await Promise.all([
      db('articles')
        .count({ c: '*' })
        .first()
        .then((r) => Number(r.c)),
      db('comments')
        .count({ c: '*' })
        .first()
        .then((r) => Number(r.c)),
      db('media')
        .count({ c: '*' })
        .first()
        .then((r) => Number(r.c)),
      db('page_visits')
        .where('viewed_at', '>=', db.raw('NOW() - INTERVAL 1 DAY'))
        .count({ c: '*' })
        .first()
        .then((r) => Number(r.c)),
    ]);

    const s = await loadDashboardStats();

    res.render('admin/dashboard/index', {
      title: 'Dashboard',
      stats: { articles, comments, media, visits24h },
      bannerStats,
      s,
      fmt,
    });
  } catch (err) {
    log.error('admin/dashboard query failed', { err: err.message });
    next(err);
  }
});

router.get('/stats', async (req, res, next) => {
  try {
    const s = await loadDashboardStats();
    res.render('admin/dashboard/stats', {
      title: 'Štatistiky',
      s,
      fmt,
    });
  } catch (err) {
    next(err);
  }
});

// =============================================================================
// Settings
// =============================================================================
const FIELD_GROUPS = {
  general: 'Všeobecné',
  appearance: 'Vzhľad',
  seo: 'SEO & Analytics',
  social: 'Sociálne siete',
  pagination: 'Stránkovanie',
  articles: 'Články',
};

router.get('/settings', requireRole('admin'), async (req, res, next) => {
  try {
    const rows = await db('settings').orderBy('field_group').orderBy('display_order');
    const groups = {};
    for (const r of rows) {
      if (!groups[r.field_group])
        groups[r.field_group] = { label: FIELD_GROUPS[r.field_group] || r.field_group, items: [] };
      groups[r.field_group].items.push(r);
    }
    res.render('admin/settings/index', {
      title: 'Nastavenia',
      groups,
      flash: {
        success: req.query.saved === '1' ? 'Nastavenia uložené.' : null,
        err: req.query.err || null,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/settings', requireRole('admin'), async (req, res, next) => {
  try {
    const accent = String(req.body.s_accent_color || '').trim();
    if (accent && !safeColor(accent)) {
      return res.redirect(
        '/admin/settings?err=' + encodeURIComponent('Accent farba nie je platná.')
      );
    }
    const rows = await db('settings').select('key', 'value_type');
    for (const r of rows) {
      const raw = req.body['s_' + r.key];
      // Vypnutý prepínač prehliadač vôbec nepošle
      if (raw === undefined && r.value_type !== 'bool') continue;
      let val = String(raw ?? '').trim();
      if (r.value_type === 'int') val = String(Math.max(0, parseInt(val, 10) || 0) || '');
      if (r.key === 'theme_default' && !['light', 'dark', 'auto'].includes(val)) val = 'dark';
      if (r.value_type === 'bool') val = raw === '1' || raw === 'on' ? '1' : '0';
      await db('settings')
        .where('key', r.key)
        .update({ value: val || null });
    }
    siteSettings.clear();
    return res.redirect('/admin/settings?saved=1');
  } catch (err) {
    return next(err);
  }
});

// =============================================================================
// Navigation editor
// =============================================================================
router.get('/navigation', requireRole('admin'), async (req, res, next) => {
  try {
    const navLinks = await db('settings').where('key', 'nav_links').first();
    const footerSections = await db('settings').where('key', 'footer_sections').first();
    const footerTagline = await db('settings').where('key', 'footer_tagline').first();
    const footerDesc = await db('settings').where('key', 'footer_description').first();
    res.render('admin/navigation/index', {
      title: 'Navigácia & Footer',
      navLinks: navLinks ? navLinks.value : '[]',
      footerSections: footerSections ? footerSections.value : '[]',
      footerTagline: footerTagline ? footerTagline.value : '',
      footerDescription: footerDesc ? footerDesc.value : '',
      csrfToken: generateToken(req, res),
      success: req.query.saved === '1',
    });
  } catch (err) {
    next(err);
  }
});

/** Pole objektov z JSON; menu číta hlavička každej stránky, preto nič iné nepustíme. */
function parseList(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value.filter((v) => v && typeof v === 'object') : [];
  } catch {
    return [];
  }
}

/** Odkazy s názvom a cestou na webe, kotvou alebo adresou http(s), mailto či tel. */
function cleanLinks(links) {
  return (Array.isArray(links) ? links : [])
    .filter((l) => l && typeof l === 'object')
    .map((l) => ({ href: String(l.href || '').trim(), label: String(l.label || '').trim() }))
    .filter((l) => l.label && /^(\/|#|https?:\/\/|mailto:|tel:)/i.test(l.href));
}

router.post('/navigation', requireRole('admin'), async (req, res, next) => {
  try {
    const sections = parseList(req.body.footer_sections).map((s) => ({
      title: String(s.title || '').trim(),
      links: cleanLinks(s.links),
    }));
    await db('settings')
      .where('key', 'nav_links')
      .update({ value: JSON.stringify(cleanLinks(parseList(req.body.nav_links))) });
    await db('settings')
      .where('key', 'footer_sections')
      .update({ value: JSON.stringify(sections) });
    await db('settings')
      .where('key', 'footer_tagline')
      .update({ value: req.body.footer_tagline || '' });
    await db('settings')
      .where('key', 'footer_description')
      .update({ value: req.body.footer_description || '' });
    siteSettings.clear();
    res.redirect('/admin/navigation?saved=1');
  } catch (err) {
    next(err);
  }
});

// =============================================================================
// 404 fallback (admin sub-router)
// =============================================================================

router.use((req, res) => {
  res.status(404).render('admin/errors/404', {
    title: 'Stránka nenájdená',
    url: req.originalUrl,
  });
});

module.exports = router;

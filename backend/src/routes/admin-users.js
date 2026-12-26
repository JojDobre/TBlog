/**
 * Admin users routes  (mounted at /admin/users)
 *
 * GET  /                    — zoznam s filtrami (role, status, search)
 * GET  /new                 — formulár nového účtu
 * POST /                    — vytvorenie účtu
 * GET  /:id                 — detail používateľa
 * POST /:id/role            — zmena role
 * POST /:id/ban             — zabanovanie
 * POST /:id/unban           — odbanovanie
 * POST /:id/reset-password  — reset hesla (manuálne alebo generované)
 * POST /:id/disable-2fa     — vypnutie dvojfaktorového prihlásenia
 * POST /:id/delete          — permanentné zmazanie
 */

'use strict';

const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const db = require('../db');
const config = require('../../../config');
const log = require('../logger');
const { requireAuth, requireRole } = require('../middleware/auth');
const { generateToken } = require('../middleware/csrf');
const auth = require('../utils/auth');
const totp = require('../utils/totp');

const router = express.Router();
router.use(requireAuth());
router.use(requireRole('admin'));

const PER_PAGE = 30;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildFlash(req) {
  return {
    success: req.query.success ? String(req.query.success) : null,
    err: req.query.err ? String(req.query.err) : null,
  };
}

function parseId(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function generateRandomPassword(length = 16) {
  return crypto.randomBytes(length).toString('base64url').slice(0, length);
}

const ROLES = ['reader', 'editor', 'admin'];

// Tab definície
const TABS = [
  { key: 'all', label: 'Všetci' },
  { key: 'admin', label: 'Admini' },
  { key: 'editor', label: 'Editori' },
  { key: 'reader', label: 'Čitatelia' },
  { key: 'banned', label: 'Zablokovaní' },
];

// Akcie nad neexistujúcim účtom by padli na cudzom kľúči alebo hlásili úspech
router.param('id', async (req, res, next, raw) => {
  try {
    const id = parseId(raw);
    if (id && (await db('users').where('id', id).first('id'))) return next();
    return res.redirect('/admin/users?err=' + encodeURIComponent('Používateľ nenájdený'));
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// LIST
// ---------------------------------------------------------------------------

router.get('/', async (req, res, next) => {
  try {
    const activeTab = TABS.find((t) => t.key === req.query.tab)?.key || 'all';
    const q = String(req.query.q || '')
      .trim()
      .slice(0, 200);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const offset = (page - 1) * PER_PAGE;

    const buildWhere = (qb) => {
      if (activeTab === 'banned') {
        qb.where('users.is_banned', true);
      } else if (['admin', 'editor', 'reader'].includes(activeTab)) {
        qb.where('users.role', activeTab);
      }
      if (q) {
        qb.where(function () {
          this.where('users.nickname', 'like', `%${q}%`).orWhere('users.email', 'like', `%${q}%`);
        });
      }
      return qb;
    };

    // Count
    const countRow = await buildWhere(db('users')).count({ c: '*' }).first();
    const total = Number(countRow.c);
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    // Rows
    const rows = await buildWhere(
      db('users').leftJoin('media', 'users.avatar_media_id', 'media.id')
    )
      .select(
        'users.id',
        'users.nickname',
        'users.email',
        'users.role',
        'users.is_banned',
        'users.last_login_at',
        'users.created_at',
        db.raw('media.thumbnail_path as avatar_path')
      )
      .orderBy('users.created_at', 'desc')
      .limit(PER_PAGE)
      .offset(offset);

    // Tab counts
    const counts = {};
    counts.all = await db('users')
      .count({ c: '*' })
      .first()
      .then((r) => Number(r.c));
    counts.admin = await db('users')
      .where('role', 'admin')
      .count({ c: '*' })
      .first()
      .then((r) => Number(r.c));
    counts.editor = await db('users')
      .where('role', 'editor')
      .count({ c: '*' })
      .first()
      .then((r) => Number(r.c));
    counts.reader = await db('users')
      .where('role', 'reader')
      .count({ c: '*' })
      .first()
      .then((r) => Number(r.c));
    counts.banned = await db('users')
      .where('is_banned', true)
      .count({ c: '*' })
      .first()
      .then((r) => Number(r.c));

    res.render('admin/users/index', {
      title: 'Používatelia',
      currentPath: '/admin/users',
      pageTitle: 'Používatelia',
      users: rows,
      tabs: TABS,
      activeTab,
      counts,
      query: { q, page, tab: activeTab },
      pagination: { total, totalPages, page, perPage: PER_PAGE },
      flash: buildFlash(req),
      csrfToken: generateToken(req, res),
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// CREATE
// ---------------------------------------------------------------------------

function renderNew(req, res, { values = {}, errors = {}, status = 200 } = {}) {
  res.status(status).render('admin/users/new', {
    title: 'Nový používateľ',
    currentPath: '/admin/users',
    pageTitle: 'Nový používateľ',
    values: { nickname: '', email: '', role: 'reader', ...values },
    errors,
    nicknameMin: auth.NICKNAME_MIN,
    nicknameMax: auth.NICKNAME_MAX,
    minPasswordLength: auth.MIN_PASSWORD_LENGTH,
    maxPasswordLength: auth.MAX_PASSWORD_LENGTH,
    csrfToken: generateToken(req, res),
  });
}

router.get('/new', (req, res) => renderNew(req, res));

router.post('/', async (req, res, next) => {
  try {
    const text = (v) => (typeof v === 'string' ? v.trim() : '');
    const values = {
      nickname: text(req.body.nickname),
      email: text(req.body.email),
      role: text(req.body.role),
    };
    // Prázdne heslo = vygeneruje sa. Heslo sa neorezáva, medzera je platný znak.
    const generate = !req.body.password;
    const password = generate ? generateRandomPassword() : req.body.password;

    const errors = {};
    const check = (field, message) => {
      if (message && !errors[field]) errors[field] = message;
    };
    check('nickname', auth.validateNickname(values.nickname));
    check('email', auth.validateEmail(values.email));
    check('password', auth.validatePassword(password));
    if (!ROLES.includes(values.role)) check('role', 'Vyber rolu.');

    const checkTaken = async () => {
      const [nick, email] = await Promise.all([
        db('users').where('nickname', values.nickname).first('id'),
        db('users').where('email', values.email).first('id'),
      ]);
      if (nick) check('nickname', 'Tento nickname je už obsadený.');
      if (email) check('email', 'Tento email je už registrovaný.');
    };
    await checkTaken();
    if (Object.keys(errors).length) return renderNew(req, res, { values, errors, status: 400 });

    let id;
    try {
      // gdpr_accepted_at ostáva prázdne — súhlas nemôže dať admin za používateľa
      [id] = await db('users').insert({
        ...values,
        password_hash: await bcrypt.hash(password, config.security.bcryptCost),
      });
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
      await checkTaken(); // medzitým sa zaregistroval niekto iný
      return renderNew(req, res, { values, errors, status: 400 });
    }
    log.info('admin user created', { userId: id, role: values.role, adminId: req.user.id });

    if (generate) {
      // Heslo ide len do tela odpovede — nikdy nie do adresy (história, logy)
      res.setHeader('Cache-Control', 'no-store');
      return await renderDetail(req, res, id, {
        flash: { success: 'Účet bol vytvorený.', err: null },
        generatedPassword: password,
      });
    }
    return res.redirect(`/admin/users/${id}?success=${encodeURIComponent('Účet bol vytvorený.')}`);
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// DETAIL
// ---------------------------------------------------------------------------

async function renderDetail(req, res, id, { flash = buildFlash(req), generatedPassword } = {}) {
  const user = await db('users')
    .leftJoin('media', 'users.avatar_media_id', 'media.id')
    .where('users.id', id)
    .select('users.*', db.raw('media.thumbnail_path as avatar_path'))
    .first();

  if (!user) return res.redirect('/admin/users?err=Používateľ nenájdený');

  // Social links
  const socialLinks = await db('user_social_links').where('user_id', id).orderBy('platform');

  // Ban history
  const bans = await db('user_bans')
    .leftJoin('users as admin', 'user_bans.banned_by', 'admin.id')
    .where('user_bans.user_id', id)
    .select('user_bans.*', 'admin.nickname as admin_nickname')
    .orderBy('user_bans.created_at', 'desc');

  // Recent comments
  const comments = await db('comments')
    .leftJoin('articles', 'comments.article_id', 'articles.id')
    .where('comments.user_id', id)
    .select(
      'comments.id',
      'comments.content',
      'comments.is_deleted_by_admin',
      'comments.created_at',
      'articles.title as article_title',
      'articles.slug as article_slug'
    )
    .orderBy('comments.created_at', 'desc')
    .limit(20);

  // Stats
  const stats = {};
  stats.comments = await db('comments')
    .where('user_id', id)
    .count({ c: '*' })
    .first()
    .then((r) => Number(r.c));
  stats.articles = await db('articles')
    .where('author_id', id)
    .count({ c: '*' })
    .first()
    .then((r) => Number(r.c));

  res.render('admin/users/detail', {
    title: user.nickname,
    currentPath: '/admin/users',
    pageTitle: user.nickname,
    u: user,
    socialLinks,
    bans,
    comments,
    stats,
    flash,
    generatedPassword: generatedPassword || null,
    has2fa: totp.isEnabled(user),
    csrfToken: generateToken(req, res),
    minPasswordLength: auth.MIN_PASSWORD_LENGTH,
  });
}

router.get('/:id', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.redirect('/admin/users');
    return await renderDetail(req, res, id);
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// CHANGE ROLE
// ---------------------------------------------------------------------------

router.post('/:id/role', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.redirect('/admin/users?err=Neplatné ID');

    const newRole = req.body.role;
    if (!ROLES.includes(newRole)) {
      return res.redirect(`/admin/users/${id}?err=Neplatná rola`);
    }

    // Nemôžeš zmeniť rolu sám sebe
    if (id === Number(req.user.id)) {
      return res.redirect(`/admin/users/${id}?err=Nemôžeš zmeniť vlastnú rolu`);
    }

    await db('users').where('id', id).update({ role: newRole });
    log.info('admin user role changed', { userId: id, newRole, adminId: req.user.id });

    res.redirect(`/admin/users/${id}?success=Rola zmenená na ${newRole}`);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// BAN
// ---------------------------------------------------------------------------

router.post('/:id/ban', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.redirect('/admin/users?err=Neplatné ID');

    if (id === Number(req.user.id)) {
      return res.redirect(`/admin/users/${id}?err=Nemôžeš zablokovať sám seba`);
    }

    const reason =
      String(req.body.reason || '')
        .trim()
        .slice(0, 1000) || null;

    const { is_banned: alreadyBanned } = await db('users').where('id', id).first('is_banned');
    if (alreadyBanned) return res.redirect(`/admin/users/${id}?err=Používateľ už je zablokovaný`);

    await db('users').where('id', id).update({ is_banned: true });
    await auth.destroyUserSessions(id);
    await db('user_bans').insert({
      user_id: id,
      banned_by: req.user.id,
      reason,
    });

    log.info('admin user banned', { userId: id, reason, adminId: req.user.id });
    res.redirect(`/admin/users/${id}?success=Používateľ bol zablokovaný`);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// UNBAN
// ---------------------------------------------------------------------------

router.post('/:id/unban', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.redirect('/admin/users?err=Neplatné ID');

    await db('users').where('id', id).update({ is_banned: false });

    // Označ posledný otvorený ban ako ukončený
    const lastBan = await db('user_bans')
      .where('user_id', id)
      .whereNull('unbanned_at')
      .orderBy('created_at', 'desc')
      .first();

    if (lastBan) {
      await db('user_bans').where('id', lastBan.id).update({ unbanned_at: db.fn.now() });
    }

    log.info('admin user unbanned', { userId: id, adminId: req.user.id });
    res.redirect(`/admin/users/${id}?success=Používateľ bol odblokovaný`);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// RESET PASSWORD
// ---------------------------------------------------------------------------

router.post('/:id/reset-password', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.redirect('/admin/users?err=Neplatné ID');

    const mode = req.body.mode; // 'manual' alebo 'generate'
    let newPassword;

    if (mode === 'manual') {
      newPassword = req.body.password;
      const pwErr = auth.validatePassword(newPassword);
      if (pwErr) {
        return res.redirect(`/admin/users/${id}?err=${encodeURIComponent(pwErr)}`);
      }
    } else {
      newPassword = generateRandomPassword();
    }

    // Pri zmene vlastného hesla zostane admin prihlásený na tomto zariadení
    await auth.changePassword(id, newPassword, {
      keepSid: id === Number(req.user.id) ? req.sessionID : null,
    });
    log.info('admin password reset', { userId: id, mode, adminId: req.user.id });

    if (mode !== 'manual') {
      // Heslo ide len do tela odpovede — nikdy nie do adresy (história, logy)
      res.setHeader('Cache-Control', 'no-store');
      return await renderDetail(req, res, id, { generatedPassword: newPassword });
    }

    res.redirect(`/admin/users/${id}?success=Heslo bolo zmenené`);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// VYPNUTIE 2FA — keď používateľ stratí telefón aj záložné kódy
// ---------------------------------------------------------------------------

router.post('/:id/disable-2fa', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.redirect('/admin/users?err=Neplatné ID');
    if (id === Number(req.user.id)) return res.redirect('/profil/2fa');
    await totp.disable(id);
    log.info('admin disabled 2fa', { userId: id, adminId: req.user.id });
    return res.redirect(`/admin/users/${id}?success=Dvojfaktorové prihlásenie bolo vypnuté`);
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// DELETE
// ---------------------------------------------------------------------------

router.post('/:id/delete', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.redirect('/admin/users?err=Neplatné ID');

    if (id === Number(req.user.id)) {
      return res.redirect(`/admin/users/${id}?err=Nemôžeš zmazať vlastný účet`);
    }

    const user = await db('users').where('id', id).first();
    if (!user) return res.redirect('/admin/users?err=Používateľ nenájdený');

    const owned = await db('articles').where('author_id', id).count({ c: '*' }).first();
    if (Number(owned.c) > 0) {
      const err = `${user.nickname} je autorom článkov (${owned.c}), preto sa účet nedá zmazať. Môžeš ho zablokovať.`;
      return res.redirect(`/admin/users/${id}?err=${encodeURIComponent(err)}`);
    }

    await auth.destroyUserSessions(id);
    await db('users').where('id', id).del();
    log.info('admin user deleted', { userId: id, nickname: user.nickname, adminId: req.user.id });

    res.redirect('/admin/users?success=Používateľ bol zmazaný');
  } catch (err) {
    next(err);
  }
});

module.exports = router;

/**
 * Dvojfaktorové prihlásenie
 *
 *   GET/POST /login/2fa            — zadanie kódu po hesle
 *   GET      /profil/2fa           — nastavenie
 *   POST     /profil/2fa/zapnut    — overenie prvého kódu, vydanie záložných kódov
 *   POST     /profil/2fa/vypnut
 *   POST     /profil/2fa/kody      — nové záložné kódy
 */

'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');

const db = require('../db');
const log = require('../logger');
const totp = require('../utils/totp');
const loginFlow = require('../utils/login-flow');
const { requireAuth } = require('../middleware/auth');
const { loginLimiter } = require('../middleware/rate-limits');

const router = express.Router();

const noStore = (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};

// ---------------------------------------------------------------------------
// Prihlásenie
// ---------------------------------------------------------------------------

const renderChallenge = (res, error = null) =>
  res.status(error ? 401 : 200).render('auth/two-factor', {
    title: 'Overenie prihlásenia',
    metaRobots: 'noindex',
    error,
  });

router.get('/login/2fa', noStore, (req, res) => {
  if (req.user) return res.redirect('/');
  if (!loginFlow.getPending(req)) return res.redirect('/login');
  return renderChallenge(res);
});

router.post('/login/2fa', loginLimiter, async (req, res, next) => {
  try {
    const pending = loginFlow.getPending(req);
    if (!pending) return res.redirect('/login');

    const user = await db('users').where('id', pending.userId).first();
    if (!user || user.is_banned) {
      delete req.session.pending2fa;
      return res.redirect('/login');
    }

    const result = await totp.verify(user, req.body.code);
    if (result === 'locked') {
      return renderChallenge(res, 'Príliš veľa nesprávnych kódov. Skús to znova o 15 minút.');
    }
    if (result !== 'ok') return renderChallenge(res, 'Nesprávny alebo už použitý kód.');

    await loginFlow.completeLogin(req, user);
    return res.redirect(pending.target);
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// Nastavenie v profile
// ---------------------------------------------------------------------------

const auth = requireAuth({ redirectTo: '/login' });

async function renderSetup(req, res, { error = null, recoveryCodes = null } = {}) {
  const user = await db('users').where('id', req.user.id).first();
  const enabled = totp.isEnabled(user);
  let secret = null;
  let qr = null;
  let codesLeft = 0;

  if (enabled) {
    const row = await db('user_recovery_codes')
      .where('user_id', user.id)
      .count({ c: '*' })
      .first();
    codesLeft = Number(row.c);
  } else {
    secret = req.session.totpSetup && totp.decrypt(req.session.totpSetup);
    if (!secret) {
      secret = totp.generateSecret();
      req.session.totpSetup = totp.encrypt(secret);
    }
    qr = await totp.qrDataUrl(secret, user.nickname);
  }

  res.status(error ? 400 : 200).render('profile/two-factor', {
    title: 'Dvojfaktorové prihlásenie',
    metaRobots: 'noindex',
    enabled,
    secret,
    qr,
    codesLeft,
    recoveryCodes,
    error,
  });
}

const passwordOk = (user, password) =>
  typeof password === 'string' && bcrypt.compare(password, user.password_hash);

router.get('/profil/2fa', auth, noStore, (req, res, next) => {
  renderSetup(req, res).catch(next);
});

router.post('/profil/2fa/zapnut', auth, noStore, loginLimiter, async (req, res, next) => {
  try {
    if (totp.isEnabled(req.user)) return res.redirect('/profil/2fa');
    if (!(await passwordOk(req.user, req.body.current_password))) {
      return await renderSetup(req, res, { error: 'Aktuálne heslo nie je správne.' });
    }
    const secret = req.session.totpSetup && totp.decrypt(req.session.totpSetup);
    const recoveryCodes = secret && (await totp.enable(req.user.id, secret, req.body.code));
    if (!recoveryCodes) {
      return await renderSetup(req, res, {
        error: 'Kód nesedí. Skontroluj, či má telefón správny čas, a skús nový kód.',
      });
    }
    delete req.session.totpSetup;
    log.info('2fa enabled', { userId: req.user.id });
    return await renderSetup(req, res, { recoveryCodes });
  } catch (err) {
    return next(err);
  }
});

/** Vypnutie aj nové kódy vyžadujú heslo + platný kód. */
async function reauthenticate(req) {
  if (!(await passwordOk(req.user, req.body.current_password))) {
    return 'Aktuálne heslo nie je správne.';
  }
  const result = await totp.verify(req.user, req.body.code);
  if (result === 'locked') return 'Príliš veľa nesprávnych kódov. Skús to znova o 15 minút.';
  return result === 'ok' ? null : 'Nesprávny alebo už použitý kód.';
}

router.post('/profil/2fa/vypnut', auth, noStore, loginLimiter, async (req, res, next) => {
  try {
    if (!totp.isEnabled(req.user)) return res.redirect('/profil/2fa');
    const error = await reauthenticate(req);
    if (error) return await renderSetup(req, res, { error });
    await totp.disable(req.user.id);
    log.info('2fa disabled', { userId: req.user.id });
    return res.redirect('/profil/2fa');
  } catch (err) {
    return next(err);
  }
});

router.post('/profil/2fa/kody', auth, noStore, loginLimiter, async (req, res, next) => {
  try {
    if (!totp.isEnabled(req.user)) return res.redirect('/profil/2fa');
    const error = await reauthenticate(req);
    if (error) return await renderSetup(req, res, { error });
    const recoveryCodes = await totp.regenerateRecoveryCodes(req.user.id);
    return await renderSetup(req, res, { recoveryCodes });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;

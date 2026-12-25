/**
 * Spoločný priebeh prihlásenia pre /login aj /admin/login:
 *   heslo → (kód 2FA) → nová session.
 */

'use strict';

const db = require('../db');
const log = require('../logger');
const totp = require('./totp');
const { safeNextUrl } = require('./url');

const PENDING_TTL_MS = 10 * 60 * 1000;

const isStaff = (user) => user.role === 'admin' || user.role === 'editor';

/** Kam po prihlásení. Redakcia ide vždy do administrácie. */
function redirectAfterLogin(user, next) {
  if (isStaff(user)) {
    return safeNextUrl(next, {
      fallback: '/admin/dashboard',
      prefix: '/admin/',
      deny: ['/admin/login', '/admin/logout', '/admin/forgot'],
    });
  }
  return safeNextUrl(next, {
    fallback: '/',
    deny: ['/login', '/register', '/registracia', '/logout', '/forgot', '/reset-hesla'],
  });
}

const regenerate = (req) =>
  new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });

const save = (req) =>
  new Promise((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });

/** Založí prihlásenú session (nové sid = ochrana pred session fixation). */
async function completeLogin(req, user) {
  await regenerate(req);
  req.session.userId = user.id;
  await save(req);
  db('users')
    .where('id', user.id)
    .update({ last_login_at: db.fn.now() })
    .catch((err) => log.warn('last_login_at update failed', { err: err.message }));
  log.info('user logged in', { userId: user.id, nickname: user.nickname, role: user.role });
}

/** Po správnom hesle: prihlási, alebo pošle na zadanie kódu 2FA. Vráti URL. */
async function afterPassword(req, user, next) {
  const target = redirectAfterLogin(user, next);
  if (!totp.isEnabled(user)) {
    await completeLogin(req, user);
    return target;
  }
  await regenerate(req);
  req.session.pending2fa = { userId: user.id, target, at: Date.now() };
  await save(req);
  return '/login/2fa';
}

/** Rozpracované prihlásenie čakajúce na kód, alebo null. */
function getPending(req) {
  const pending = req.session && req.session.pending2fa;
  if (!pending || Date.now() - pending.at > PENDING_TTL_MS) return null;
  return pending;
}

module.exports = { afterPassword, completeLogin, getPending, isStaff, redirectAfterLogin };

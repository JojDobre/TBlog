/**
 * Auth utilities — pure funkcie pre overenie hesla, zmenu hesla, atď.
 *
 * Používa bcryptjs (cost 12). Bezpečnostné odpovede sú normalizované
 * (lowercase + trim) pred hashovaním aj pri overovaní.
 */

'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../../../config');

// Pre-vyrobený dummy hash, používa sa pri neexistujúcom usernamoch aby
// timing odpovede pre validný/nevalidný nickname bol porovnateľný.
// (basic timing-attack mitigation)
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', config.security.bcryptCost);

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

/**
 * Overí nickname + heslo.
 *
 * Návratová hodnota:
 *   { ok: true,  user }                      — úspech
 *   { ok: false, reason: 'invalid' }         — zlý nickname alebo heslo
 *   { ok: false, reason: 'banned',  user }   — heslo OK, ale účet je banovaný
 */
async function verifyCredentials(nickname, password) {
  if (typeof nickname !== 'string' || typeof password !== 'string') {
    // ešte aj tak voláme bcrypt, aby čas bol konštantný
    await bcrypt.compare('x', DUMMY_HASH);
    return { ok: false, reason: 'invalid' };
  }

  const trimmed = nickname.trim();
  if (!trimmed || !password) {
    await bcrypt.compare('x', DUMMY_HASH);
    return { ok: false, reason: 'invalid' };
  }

  const user = await db('users').where('nickname', trimmed).first();

  if (!user) {
    // konzistentné timing — vždy spustíme bcrypt
    await bcrypt.compare(password, DUMMY_HASH);
    return { ok: false, reason: 'invalid' };
  }

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    return { ok: false, reason: 'invalid' };
  }

  if (user.is_banned) {
    return { ok: false, reason: 'banned', user };
  }

  return { ok: true, user };
}

// ---------------------------------------------------------------------------
// Security answer (password reset flow)
// ---------------------------------------------------------------------------

/**
 * Vráti bezpečnostnú otázku usera (text). null ak nemá žiadnu.
 */
async function getSecurityQuestion(userId) {
  const sa = await db('user_security_answers')
    .leftJoin('security_questions', 'user_security_answers.question_id', 'security_questions.id')
    .select(
      'user_security_answers.id',
      'user_security_answers.custom_question',
      'security_questions.text as predefined_text'
    )
    .where('user_security_answers.user_id', userId)
    .first();

  if (!sa) return null;
  return sa.custom_question || sa.predefined_text || null;
}

/**
 * Overí odpoveď na bezpečnostnú otázku.
 * Odpoveď sa pred porovnaním normalizuje (lowercase + trim) — rovnako ako
 * pri ukladaní v setup-admin.js.
 */
async function verifySecurityAnswer(userId, answer) {
  if (typeof answer !== 'string' || !answer.trim()) return false;

  const sa = await db('user_security_answers').where('user_id', userId).first();
  if (!sa) return false;

  return bcrypt.compare(answer.toLowerCase().trim(), sa.answer_hash);
}

// ---------------------------------------------------------------------------
// Údaje účtu — registrácia aj vytvorenie v administrácii
// ---------------------------------------------------------------------------

const NICKNAME_MIN = 3;
const NICKNAME_MAX = 64;
const NICKNAME_RE = /^[a-zA-Z0-9_-]+$/;

/** Vráti null ak je nickname OK, inak text chyby. */
function validateNickname(s) {
  if (typeof s !== 'string') return 'Nickname je povinný.';
  const t = s.trim();
  if (t.length < NICKNAME_MIN || t.length > NICKNAME_MAX) {
    return `Nickname musí mať ${NICKNAME_MIN}–${NICKNAME_MAX} znakov.`;
  }
  if (!NICKNAME_RE.test(t)) return 'Nickname môže obsahovať len písmená, čísla, _ a -';
  return null;
}

/** Vráti null ak je email OK, inak text chyby. */
function validateEmail(s) {
  if (typeof s !== 'string' || !s) return 'Email je povinný.';
  if (s.length > 255) return 'Email je príliš dlhý.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return 'Neplatný email.';
  return null;
}

// ---------------------------------------------------------------------------
// Password change
// ---------------------------------------------------------------------------

const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 200;

/**
 * Validuje formát hesla.
 * Vráti null ak je OK, inak text chyby.
 */
function validatePassword(password) {
  if (typeof password !== 'string') return 'Heslo je povinné.';
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Heslo musí mať aspoň ${MIN_PASSWORD_LENGTH} znakov.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Heslo je príliš dlhé (max ${MAX_PASSWORD_LENGTH} znakov).`;
  }
  return null;
}

/**
 * Odhlási usera na všetkých zariadeniach (voliteľne okrem jednej session).
 */
async function destroyUserSessions(userId, exceptSid = null) {
  const qb = db('sessions').whereRaw("JSON_EXTRACT(sess, '$.userId') = ?", [Number(userId)]);
  if (exceptSid) qb.whereNot('sid', exceptSid);
  return qb.del();
}

/**
 * Zahashuje a uloží nové heslo, zneplatní odkazy na reset a odhlási ostatné
 * zariadenia. `keepSid` = session, ktorá má zostať prihlásená.
 */
async function changePassword(userId, newPassword, { keepSid = null } = {}) {
  const hash = await bcrypt.hash(newPassword, config.security.bcryptCost);
  await db('users').where('id', userId).update({
    password_hash: hash,
    updated_at: db.fn.now(),
  });
  await db('password_reset_tokens').where('user_id', userId).del();
  await destroyUserSessions(userId, keepSid);
}

// ---------------------------------------------------------------------------
// Reset hesla cez e-mail
// ---------------------------------------------------------------------------

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hodina

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** Vytvorí jednorazový token. V DB je len jeho hash. */
async function createResetToken(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db('password_reset_tokens').where('user_id', userId).del();
  await db('password_reset_tokens').insert({
    user_id: userId,
    token_hash: hashToken(token),
    expires_at: new Date(Date.now() + RESET_TOKEN_TTL_MS),
  });
  return token;
}

/** Vráti usera pre platný token, inak null. */
async function findUserByResetToken(token) {
  if (typeof token !== 'string' || !/^[\w-]{20,100}$/.test(token)) return null;
  const user = await db('password_reset_tokens as t')
    .join('users', 't.user_id', 'users.id')
    .where('t.token_hash', hashToken(token))
    .where('t.expires_at', '>', new Date())
    .select('users.*')
    .first();
  return user && !user.is_banned ? user : null;
}

// ---------------------------------------------------------------------------
// Limit pokusov na bezpečnostnú otázku (na účet, nie na IP)
// ---------------------------------------------------------------------------

const RESET_MAX_FAILURES_PER_DAY = 5;

/** true ak má účet za posledných 24 h priveľa nesprávnych odpovedí. */
async function isResetLocked(userId) {
  const row = await db('login_attempts')
    .where({ identifier: `reset:${userId}`, success: false })
    .where('attempted_at', '>', new Date(Date.now() - 24 * 60 * 60 * 1000))
    .count({ c: '*' })
    .first();
  return Number(row.c) >= RESET_MAX_FAILURES_PER_DAY;
}

// ---------------------------------------------------------------------------
// Login attempts logging
// ---------------------------------------------------------------------------

/**
 * Zapíše pokus o prihlásenie do login_attempts (best-effort, nikdy nezhoria).
 */
async function recordLoginAttempt({ identifier, success }) {
  try {
    await db('login_attempts').insert({
      identifier: (identifier || '').slice(0, 255),
      ip: null, // VARBINARY(16) — IP do binárnej formy doplníme v Phase 16
      success: !!success,
    });
  } catch (_) {
    // tichá chyba — nemá zmysel rušiť login kvôli auditu
  }
}

module.exports = {
  verifyCredentials,
  getSecurityQuestion,
  verifySecurityAnswer,
  validateNickname,
  validateEmail,
  validatePassword,
  changePassword,
  destroyUserSessions,
  createResetToken,
  findUserByResetToken,
  isResetLocked,
  recordLoginAttempt,
  NICKNAME_MIN,
  NICKNAME_MAX,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
};

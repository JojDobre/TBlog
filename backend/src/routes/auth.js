/**
 * Public auth routes
 *
 *   GET/POST /register   — registrácia readera
 *   GET/POST /login      — verejný login (reader, ale aj admin/editor)
 *   POST     /logout
 *   GET/POST /forgot     — reset cez e-mail, bez e-mailovej služby cez bezp. otázku
 *   GET/POST /reset-hesla/:token — nové heslo z odkazu v e-maile (všetky role)
 *
 * Reader = automatická rola pre samoregistráciu.
 * Admin/editor sa cez /login môže tiež prihlásiť, ale dostane redirect
 * do /admin/dashboard.
 */

'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');

const db = require('../db');
const log = require('../logger');
const auth = require('../utils/auth');
const config = require('../../../config');
const loginFlow = require('../utils/login-flow');
const mailer = require('../utils/mailer');
const turnstile = require('../utils/turnstile');
const { loginLimiter, formLimiter } = require('../middleware/rate-limits');

const router = express.Router();

const NICKNAME_MIN = 3;
const NICKNAME_MAX = 64;
const NICKNAME_RE = /^[a-zA-Z0-9_-]+$/;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function validateNickname(s) {
  if (typeof s !== 'string') return 'Nickname je povinný.';
  const t = s.trim();
  if (t.length < NICKNAME_MIN || t.length > NICKNAME_MAX) {
    return `Nickname musí mať ${NICKNAME_MIN}–${NICKNAME_MAX} znakov.`;
  }
  if (!NICKNAME_RE.test(t)) {
    return 'Nickname môže obsahovať len písmená, čísla, _ a -';
  }
  return null;
}

function validateEmail(s) {
  if (typeof s !== 'string' || !s) return 'Email je povinný.';
  if (s.length > 255) return 'Email je príliš dlhý.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return 'Neplatný email.';
  return null;
}

async function loadActiveQuestions() {
  return db('security_questions')
    .where('is_active', true)
    .orderBy('id')
    .select('id', 'text');
}

// =============================================================================
// REGISTER
// =============================================================================

router.get('/register', async (req, res, next) => {
  if (req.user) return res.redirect('/');
  try {
    const questions = await loadActiveQuestions();
    res.render('auth/register', {
      title: 'Registrácia',
      error: null,
      values: { nickname: '', email: '', custom_question: '' },
      questions,
      minPasswordLength: auth.MIN_PASSWORD_LENGTH,
    });
  } catch (err) { next(err); }
});

router.post('/register', loginLimiter, async (req, res, next) => {
  try {
    const questions = await loadActiveQuestions();
    const {
      nickname = '', email = '', password = '', password2 = '',
      question_id = '', custom_question = '', answer = '', gdpr = '',
    } = req.body;

    const values = {
      nickname: String(nickname).slice(0, NICKNAME_MAX),
      email: String(email).slice(0, 255),
      custom_question: String(custom_question).slice(0, 255),
    };

    const renderError = (error) =>
      res.status(400).render('auth/register', {
        title: 'Registrácia', error, values, questions,
        minPasswordLength: auth.MIN_PASSWORD_LENGTH,
      });

    if (!(await turnstile.verify(req))) return renderError(turnstile.ERROR_MESSAGE);

    // 1. Validácia
    let err = validateNickname(nickname);
    if (err) return renderError(err);

    err = validateEmail(email);
    if (err) return renderError(err);

    err = auth.validatePassword(password);
    if (err) return renderError(err);

    if (password !== password2) {
      return renderError('Heslá sa nezhodujú.');
    }

    if (gdpr !== 'on' && gdpr !== 'true') {
      return renderError('Musíš súhlasiť so spracovaním osobných údajov.');
    }

    // bezp. otázka — buď z predefined, alebo custom
    const qid = question_id ? parseInt(question_id, 10) : null;
    const customQ = custom_question.trim();
    if (!qid && !customQ) {
      return renderError('Vyber bezpečnostnú otázku alebo zadaj vlastnú.');
    }
    if (qid && !questions.find((q) => q.id === qid)) {
      return renderError('Vybraná otázka neexistuje.');
    }
    if (!qid && (customQ.length < 5 || customQ.length > 255)) {
      return renderError('Vlastná otázka musí mať 5–255 znakov.');
    }

    if (typeof answer !== 'string' || answer.trim().length < 3) {
      return renderError('Odpoveď musí mať aspoň 3 znaky.');
    }

    // 2. Unikátnosť
    const trimmedNick = nickname.trim();
    const trimmedEmail = email.trim();
    const [nickTaken, emailTaken] = await Promise.all([
      db('users').where('nickname', trimmedNick).first(),
      db('users').where('email', trimmedEmail).first(),
    ]);
    if (nickTaken) return renderError('Tento nickname je už obsadený.');
    if (emailTaken) return renderError('Tento email je už registrovaný.');

    // 3. Hash
    const passwordHash = await bcrypt.hash(password, config.security.bcryptCost);
    const answerHash = await bcrypt.hash(
      answer.toLowerCase().trim(), config.security.bcryptCost
    );

    // 4. Insert + auto-login v transakcii
    let newUserId;
    await db.transaction(async (trx) => {
      const ins = await trx('users').insert({
        role: 'reader',
        nickname: trimmedNick,
        email: trimmedEmail,
        password_hash: passwordHash,
        gdpr_accepted_at: trx.fn.now(),
      });
      newUserId = Array.isArray(ins) ? ins[0] : ins;

      await trx('user_security_answers').insert({
        user_id: newUserId,
        question_id: qid || null,
        custom_question: qid ? null : customQ,
        answer_hash: answerHash,
      });
    });

    log.info('user registered', { userId: newUserId, nickname: trimmedNick });

    // 5. Auto-login
    await loginFlow.completeLogin(req, { id: newUserId, nickname: trimmedNick, role: 'reader' });
    return res.redirect('/');
  } catch (e) { return next(e); }
});

// =============================================================================
// LOGIN
// =============================================================================

router.get('/login', (req, res) => {
  if (req.user) {
    return res.redirect(loginFlow.redirectAfterLogin(req.user, req.query.next));
  }
  res.render('auth/login', {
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
      const error = result.reason === 'banned'
        ? 'Tento účet je zablokovaný.'
        : 'Nesprávny nickname alebo heslo.';
      return res.status(401).render('auth/login', {
        title: 'Prihlásenie', error, info: null,
        nickname: typeof nickname === 'string' ? nickname.slice(0, NICKNAME_MAX) : '',
        nextUrl: typeof nextUrl === 'string' ? nextUrl : '',
      });
    }

    return res.redirect(await loginFlow.afterPassword(req, result.user, nextUrl));
  } catch (e) { next(e); }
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
    res.redirect('/');
  });
});

// =============================================================================
// FORGOT
// =============================================================================

const RESET_LOCKED = 'Priveľa nesprávnych odpovedí. Skús to znova zajtra alebo napíš redakcii.';

function renderForgot(res, opts = {}) {
  return res.status(opts.status || 200).render('auth/forgot', {
    title: 'Zabudnuté heslo',
    metaRobots: 'noindex',
    step: opts.step || 'identify',
    byEmail: mailer.isEnabled(),
    error: opts.error || null,
    info: opts.info || null,
    nickname: opts.nickname || '',
    question: opts.question || null,
    minPasswordLength: auth.MIN_PASSWORD_LENGTH,
  });
}

/** Pošle odkaz na reset. Odpoveď pre návštevníka je vždy rovnaká. */
async function sendResetLink(identifier) {
  const value = identifier.trim();
  const user = await db('users')
    .where(value.includes('@') ? { email: value } : { nickname: value })
    .first();
  if (!user || user.is_banned || !user.email) return;
  const token = await auth.createResetToken(user.id);
  await mailer.sendPasswordReset(user, `${config.app.baseUrl}/reset-hesla/${token}`);
}

router.get('/forgot', (req, res) => {
  if (req.session) delete req.session.passwordReset;
  renderForgot(res);
});

router.post('/forgot', loginLimiter, async (req, res, next) => {
  try {
    const { nickname } = req.body;

    // S e-mailovou službou sa bezpečnostná otázka vôbec nepoužíva
    if (mailer.isEnabled()) {
      if (typeof nickname !== 'string' || !nickname.trim()) {
        return renderForgot(res, { status: 400, error: 'Zadaj svoj nickname alebo e-mail.' });
      }
      return formLimiter(req, res, (limitErr) => {
        if (limitErr) return next(limitErr);
        // Nečakáme na odoslanie — čas odpovede by prezradil, či účet existuje
        sendResetLink(nickname).catch((err) =>
          log.error('password reset e-mail failed', { err: err.message })
        );
        return renderForgot(res, {
          info: 'Ak taký účet existuje, poslali sme naň e-mail s odkazom na nové heslo. Platí 1 hodinu.',
        });
      });
    }

    const reset = req.session.passwordReset;

    // KROK 2 — reset
    if (reset && reset.userId) {
      const { answer, password, password2 } = req.body;
      const retry = (error) =>
        renderForgot(res, {
          status: 400, step: 'reset', error, nickname: reset.nickname, question: reset.question,
        });

      const pwErr = auth.validatePassword(password);
      if (pwErr) return retry(pwErr);
      if (password !== password2) return retry('Heslá sa nezhodujú.');
      if (typeof answer !== 'string' || !answer.trim()) return retry('Zadaj odpoveď na otázku.');

      // rola aj ban sa mohli medzitým zmeniť
      const account = await db('users').where('id', reset.userId).first();
      if (!account || account.is_banned || account.role !== 'reader') {
        delete req.session.passwordReset;
        return renderForgot(res, { status: 401, error: 'Účet sa nedá obnoviť.' });
      }
      if (await auth.isResetLocked(account.id)) {
        delete req.session.passwordReset;
        return renderForgot(res, { status: 401, error: RESET_LOCKED });
      }

      const okAnswer = await auth.verifySecurityAnswer(account.id, answer);
      if (!okAnswer) {
        await auth.recordLoginAttempt({ identifier: `reset:${account.id}`, success: false });
        return retry('Nesprávna odpoveď.');
      }

      await auth.changePassword(account.id, password);
      log.info('password reset succeeded', { userId: account.id });
      delete req.session.passwordReset;
      return renderPasswordChanged(res);
    }

    // KROK 1 — nickname → otázka
    if (typeof nickname !== 'string' || !nickname.trim()) {
      return renderForgot(res, { status: 400, error: 'Zadaj svoj nickname.' });
    }

    const user = await db('users').where('nickname', nickname.trim()).first();
    // Bezpečnostná otázka stačí len čitateľom, nikdy nie redakcii
    const question =
      user && !user.is_banned && user.role === 'reader'
        ? await auth.getSecurityQuestion(user.id)
        : null;
    if (!question) return renderForgot(res, { status: 401, error: 'Účet sa nedá obnoviť.' });
    if (await auth.isResetLocked(user.id)) {
      return renderForgot(res, { status: 401, error: RESET_LOCKED });
    }

    req.session.passwordReset = { userId: user.id, nickname: user.nickname, question };
    return renderForgot(res, { step: 'reset', nickname: user.nickname, question });
  } catch (e) { return next(e); }
});

// =============================================================================
// RESET HESLA — odkaz z e-mailu
// =============================================================================

function renderPasswordChanged(res) {
  return res.render('auth/login', {
    title: 'Prihlásenie',
    info: 'Heslo bolo zmenené. Prihlás sa novým heslom.',
    error: null, nickname: '', nextUrl: '',
  });
}

/** Token v adrese nesmie uniknúť cez cache, vyhľadávače ani hlavičku Referer. */
router.use('/reset-hesla', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const renderResetForm = (res, token, { error = null, status = 200, valid = true } = {}) =>
  res.status(status).render('auth/reset', {
    title: 'Nové heslo', metaRobots: 'noindex', token, error, valid,
    minPasswordLength: auth.MIN_PASSWORD_LENGTH,
  });

router.get('/reset-hesla/:token', async (req, res, next) => {
  try {
    const user = await auth.findUserByResetToken(req.params.token);
    return renderResetForm(res, req.params.token, { valid: !!user, status: user ? 200 : 410 });
  } catch (e) { return next(e); }
});

router.post('/reset-hesla/:token', loginLimiter, async (req, res, next) => {
  try {
    const { token } = req.params;
    const user = await auth.findUserByResetToken(token);
    if (!user) return renderResetForm(res, token, { valid: false, status: 410 });

    const { password, password2 } = req.body;
    const error =
      auth.validatePassword(password) || (password !== password2 ? 'Heslá sa nezhodujú.' : null);
    if (error) return renderResetForm(res, token, { error, status: 400 });

    await auth.changePassword(user.id, password);
    log.info('password reset by e-mail succeeded', { userId: user.id });
    return renderPasswordChanged(res);
  } catch (e) { return next(e); }
});

// Časté „slovenské“ adresy
router.get('/registracia', (req, res) => res.redirect(301, '/register'));

module.exports = router;

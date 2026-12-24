/**
 * Newsletter — verejná časť
 *
 *   GET  /newsletter                   → formulár na titulke
 *   POST /api/newsletter/subscribe     — AJAX prihlásenie
 *   GET  /newsletter/potvrdit/:token   — stránka s potvrdením odberu
 *   POST /newsletter/potvrdit/:token
 *   GET  /newsletter/odhlasit/:token   — stránka s potvrdením odhlásenia
 *   POST /newsletter/odhlasit/:token   — aj odhlásenie jedným klikom z mailboxu
 *
 * Zmeny robí až POST: odkazy v e-mailoch vopred otvárajú antivírusy a náhľady.
 * Ak je nastavené odosielanie e-mailov, odber začne platiť až po potvrdení.
 */

'use strict';

const express = require('express');
const crypto = require('crypto');
const config = require('../../../config');
const db = require('../db');
const log = require('../logger');
const mailer = require('../utils/mailer');
const turnstile = require('../utils/turnstile');
const { formLimiter } = require('../middleware/rate-limits');

const router = express.Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const CONFIRM_VALID_MS = 7 * 86_400_000;
const CONFIRM_RESEND_MS = 10 * 60_000;

const newToken = () => crypto.randomBytes(32).toString('hex');

router.get('/newsletter', (req, res) => res.redirect('/#newsletter'));

// ---------------------------------------------------------------------------
// Prihlásenie
// ---------------------------------------------------------------------------

async function requestConfirmation(email, source, existing) {
  // Odpoveď je pre všetkých rovnaká, aby sa nedalo zisťovať, kto odoberá
  if (existing?.is_active) return;
  if (existing?.confirm_sent_at && Date.now() - existing.confirm_sent_at < CONFIRM_RESEND_MS) {
    return;
  }

  const fields = { confirm_token: newToken(), confirm_sent_at: new Date(), source };
  if (existing) {
    await db('newsletter_subscribers').where('id', existing.id).update(fields);
  } else {
    await db('newsletter_subscribers').insert({
      ...fields,
      email,
      unsubscribe_token: newToken(),
      is_active: false,
    });
  }
  await mailer.sendNewsletterConfirmation(
    email,
    `${config.app.baseUrl}/newsletter/potvrdit/${fields.confirm_token}`
  );
}

async function activateDirectly(email, source, existing) {
  if (existing) {
    await db('newsletter_subscribers')
      .where('id', existing.id)
      .update({ is_active: true, unsubscribed_at: null, source });
  } else {
    await db('newsletter_subscribers').insert({
      email,
      unsubscribe_token: newToken(),
      is_active: true,
      source,
    });
  }
}

router.post('/api/newsletter/subscribe', formLimiter, async (req, res) => {
  try {
    const email = String(req.body.email || '')
      .trim()
      .toLowerCase();
    const source = String(req.body.source || 'homepage').slice(0, 100);

    if (email.length > 255 || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'Zadaj platnú emailovú adresu.' });
    }
    if (!(await turnstile.verify(req))) {
      return res.status(400).json({ error: turnstile.ERROR_MESSAGE });
    }

    const existing = await db('newsletter_subscribers').where('email', email).first();
    if (mailer.isEnabled()) {
      await requestConfirmation(email, source, existing);
      return res.json({ ok: true, message: 'Skontroluj e-mail a potvrď odber.' });
    }
    await activateDirectly(email, source, existing);
    return res.json({ ok: true, message: 'Ďakujeme, si prihlásený do newslettera!' });
  } catch (err) {
    log.error('newsletter subscribe failed', { err: err.message });
    return res.status(500).json({ error: 'Nastala chyba, skús to znova.' });
  }
});

// ---------------------------------------------------------------------------
// Potvrdenie a odhlásenie
// ---------------------------------------------------------------------------

function renderPage(res, page) {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(page.ok === false ? 404 : 200).render('newsletter/status', {
    title: 'Newsletter',
    currentPath: '/newsletter',
    metaRobots: 'noindex, nofollow',
    action: null,
    ok: true,
    ...page,
  });
}

const invalidLink = (res) =>
  renderPage(res, {
    ok: false,
    heading: 'Odkaz už neplatí',
    message: 'Tento odkaz vypršal alebo už bol použitý.',
  });

const findToConfirm = async (token) =>
  TOKEN_RE.test(token)
    ? db('newsletter_subscribers')
        .where('confirm_token', token)
        .where('confirm_sent_at', '>', new Date(Date.now() - CONFIRM_VALID_MS))
        .first()
    : null;

const findToUnsubscribe = async (token) =>
  TOKEN_RE.test(token)
    ? db('newsletter_subscribers').where('unsubscribe_token', token).first()
    : null;

router.get('/newsletter/potvrdit/:token', async (req, res, next) => {
  try {
    if (!(await findToConfirm(req.params.token))) return invalidLink(res);
    return renderPage(res, {
      heading: 'Potvrď odber',
      message: 'Klikni na tlačidlo a náš newsletter ti začne chodiť.',
      action: { url: req.path, label: 'Potvrdiť odber' },
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/newsletter/potvrdit/:token', async (req, res, next) => {
  try {
    const sub = await findToConfirm(req.params.token);
    if (!sub) return invalidLink(res);
    await db('newsletter_subscribers').where('id', sub.id).update({
      is_active: true,
      confirmed_at: new Date(),
      confirm_token: null,
      unsubscribed_at: null,
    });
    log.info('newsletter subscription confirmed', { id: sub.id });
    return renderPage(res, { heading: 'Hotovo', message: 'Odber newslettera je potvrdený.' });
  } catch (err) {
    return next(err);
  }
});

router.get('/newsletter/odhlasit/:token', async (req, res, next) => {
  try {
    if (!(await findToUnsubscribe(req.params.token))) return invalidLink(res);
    return renderPage(res, {
      heading: 'Odhlásenie z newslettera',
      message: 'Naozaj už nechceš dostávať náš newsletter?',
      action: { url: req.path, label: 'Odhlásiť sa' },
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/newsletter/odhlasit/:token', async (req, res, next) => {
  try {
    const sub = await findToUnsubscribe(req.params.token);
    if (!sub) return invalidLink(res);
    if (sub.is_active) {
      await db('newsletter_subscribers')
        .where('id', sub.id)
        .update({ is_active: false, unsubscribed_at: new Date(), confirm_token: null });
      log.info('newsletter unsubscribed', { id: sub.id });
    }
    return renderPage(res, {
      heading: 'Odhlásenie úspešné',
      message: 'Newsletter ti už chodiť nebude.',
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;

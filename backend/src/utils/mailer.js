/**
 * Odosielanie e-mailov cez Brevo alebo Resend (HTTP API).
 * Potrebuje kľúč služby, MAIL_FROM a BASE_URL (odkazy v e-mailoch sa nikdy
 * neskladajú z hlavičky Host). Bez nich je vypnuté — over cez isEnabled().
 */

'use strict';

const config = require('../../../config');
const log = require('../logger');
const { requestJson } = require('./http');

const { mail } = config;

function provider() {
  if (!mail.from || !config.app.baseUrl) return null;
  if (mail.brevoApiKey) return 'brevo';
  if (mail.resendApiKey) return 'resend';
  return null;
}

const isEnabled = () => provider() !== null;

const escapeHtml = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

/** Jednotný vzhľad e-mailov. `bodyHtml` musí byť už bezpečné HTML. */
function layout({ title, bodyHtml, footerHtml = '' }) {
  return (
    '<!doctype html><html lang="sk"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
    '<body style="margin:0;background:#f3f5f4;font-family:Arial,Helvetica,sans-serif;color:#1b2420">' +
    '<div style="max-width:600px;margin:0 auto;padding:24px 16px">' +
    `<p style="font-weight:bold;font-size:18px;margin:0 0 16px">${escapeHtml(mail.fromName)}</p>` +
    '<div style="background:#ffffff;border-radius:12px;padding:28px 24px;line-height:1.55">' +
    `<h1 style="font-size:22px;line-height:1.3;margin:0 0 16px">${escapeHtml(title)}</h1>` +
    bodyHtml +
    '</div>' +
    `<div style="font-size:12px;color:#66736d;padding:16px 4px;line-height:1.5">${footerHtml}</div>` +
    '</div></body></html>'
  );
}

const button = (url, label) =>
  `<p style="margin:24px 0"><a href="${escapeHtml(url)}" style="background:#14804a;color:#ffffff;` +
  'text-decoration:none;padding:12px 22px;border-radius:8px;display:inline-block;font-weight:bold">' +
  `${escapeHtml(label)}</a></p>`;

/**
 * Pošle jeden e-mail. Pri zlyhaní vyhodí ApiError (s HTTP statusom služby).
 */
async function send({ to, subject, html, text, headers }) {
  const via = provider();
  if (!via) throw new Error('Odosielanie e-mailov nie je nastavené.');

  if (via === 'brevo') {
    await requestJson('Brevo', 'https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': mail.brevoApiKey },
      body: JSON.stringify({
        sender: { email: mail.from, name: mail.fromName },
        to: [{ email: to }],
        subject,
        htmlContent: html,
        textContent: text,
        ...(headers && { headers }),
      }),
    });
  } else {
    await requestJson('Resend', 'https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mail.resendApiKey}`,
      },
      body: JSON.stringify({
        from: `${mail.fromName.replace(/[<>"\r\n]/g, '')} <${mail.from}>`,
        to: [to],
        subject,
        html,
        text,
        ...(headers && { headers }),
      }),
    });
  }
}

async function sendPasswordReset(user, url) {
  await send({
    to: user.email,
    subject: 'Obnova hesla',
    text:
      `Ahoj ${user.nickname},\n\nnové heslo si nastavíš na tejto adrese (platí 1 hodinu):\n${url}\n\n` +
      'Ak si o obnovu nežiadal/a, e-mail ignoruj. Heslo ostáva bez zmeny.',
    html: layout({
      title: 'Obnova hesla',
      bodyHtml:
        `<p>Ahoj ${escapeHtml(user.nickname)},</p>` +
        '<p>klikni na tlačidlo a nastav si nové heslo. Odkaz platí 1 hodinu.</p>' +
        button(url, 'Nastaviť nové heslo') +
        '<p>Ak si o obnovu nežiadal/a, e-mail ignoruj. Heslo ostáva bez zmeny.</p>',
    }),
  });
  log.info('password reset e-mail sent', { userId: user.id });
}

async function sendNewsletterConfirmation(email, url) {
  await send({
    to: email,
    subject: 'Potvrď odber newslettera',
    text: `Odber newslettera potvrdíš na tejto adrese:\n${url}\n\nAk si sa neprihlásil/a, e-mail ignoruj.`,
    html: layout({
      title: 'Potvrď odber newslettera',
      bodyHtml:
        '<p>Zostáva posledný krok. Kliknutím potvrdíš, že chceš dostávať náš newsletter.</p>' +
        button(url, 'Potvrdiť odber') +
        '<p>Ak si sa neprihlásil/a, e-mail ignoruj a nič ti posielať nebudeme.</p>',
    }),
  });
}

/** Upozornenie redakcii na správu z kontaktného formulára. */
async function sendContactNotification(to, { name, email, subject, message }) {
  await send({
    to,
    subject: `Správa z webu: ${subject || name}`.replace(/[\r\n]+/g, ' ').slice(0, 200),
    text: `Od: ${name} <${email}>\nPredmet: ${subject || '—'}\n\n${message}`,
    html: layout({
      title: subject || 'Správa z kontaktného formulára',
      bodyHtml:
        `<p><strong>${escapeHtml(name)}</strong> &lt;${escapeHtml(email)}&gt;</p>` +
        `<p style="white-space:pre-wrap">${escapeHtml(message)}</p>`,
    }),
  });
}

module.exports = {
  isEnabled,
  provider,
  send,
  layout,
  button,
  escapeHtml,
  sendPasswordReset,
  sendNewsletterConfirmation,
  sendContactNotification,
};

/**
 * Hlásenie chýb do Sentry (alebo kompatibilnej služby) bez ďalšej závislosti.
 * Vypnuté, kým v .env nie je SENTRY_DSN. Posiela sa len text chyby a stack —
 * žiadne údaje o návštevníkovi, hlavičky ani telo požiadavky.
 */

'use strict';

const crypto = require('crypto');
const os = require('os');
const config = require('../../../config');

const REPEAT_MS = 60_000; // rovnaká chyba najviac raz za minútu
const MAX_TRACKED = 500;
const lastSent = new Map();

function parseDsn(dsn) {
  try {
    const url = new URL(dsn);
    const parts = url.pathname.split('/').filter(Boolean);
    const projectId = parts.pop();
    if (!url.username || !projectId) return null;
    const prefix = parts.length ? '/' + parts.join('/') : '';
    return {
      endpoint: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
      key: url.username,
    };
  } catch {
    return null;
  }
}

const target = config.errorReporting.sentryDsn ? parseDsn(config.errorReporting.sentryDsn) : null;

const scrub = (text) =>
  String(text ?? '')
    .replace(/[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+/g, '[e-mail]')
    .replace(/\/(reset-hesla|newsletter\/\w+)\/[\w-]+/g, '/$1/[token]')
    .slice(0, 8000);

function buildEnvelope(message, meta) {
  const eventId = crypto.randomUUID().replace(/-/g, '');
  const sentAt = new Date().toISOString();
  const event = {
    event_id: eventId,
    timestamp: sentAt,
    level: 'error',
    platform: 'node',
    environment: config.app.env,
    server_name: os.hostname(),
    message: { formatted: scrub(meta.err ? `${message}: ${meta.err}` : message) },
    fingerprint: [message, scrub(meta.err || meta.reason).slice(0, 200)],
    extra: { stack: scrub(meta.stack), reason: scrub(meta.reason) },
  };
  return [
    JSON.stringify({ event_id: eventId, sent_at: sentAt }),
    JSON.stringify({ type: 'event' }),
    JSON.stringify(event),
  ].join('\n');
}

/** Nikdy nevyhodí výnimku a nečaká sa naň. Nesmie používať logger (cyklus). */
function report(message, meta = {}) {
  if (!target) return;
  const id = `${message}|${meta.err || meta.reason || ''}`;
  const now = Date.now();
  if (now - (lastSent.get(id) || 0) < REPEAT_MS) return;
  if (lastSent.size >= MAX_TRACKED) lastSent.clear();
  lastSent.set(id, now);

  fetch(target.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-sentry-envelope',
      'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=bytezone/1.0, sentry_key=${target.key}`,
    },
    body: buildEnvelope(message, meta),
    signal: AbortSignal.timeout(5000),
  }).catch((err) => console.error('error report failed: ' + err.message));
}

module.exports = { report, parseDsn, buildEnvelope };

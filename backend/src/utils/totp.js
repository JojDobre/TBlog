/**
 * Dvojfaktorové prihlásenie — TOTP podľa RFC 6238 (Google Authenticator, Authy…)
 *
 * Tajný kľúč je v DB zašifrovaný (AES-256-GCM, kľúč odvodený zo SESSION_SECRET).
 * Po zmene SESSION_SECRET sa preto nedá prečítať — vtedy pomôžu záložné kódy
 * alebo `npm run reset:password -- --disable-2fa`.
 */

'use strict';

const crypto = require('crypto');
const QRCode = require('qrcode');
const db = require('../db');
const config = require('../../../config');

const STEP_SECONDS = 30;
const DIGITS = 6;
const WINDOW = 1; // tolerancia ±30 s na nepresné hodiny
const RECOVERY_CODES = 10;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const encryptionKey = Buffer.from(
  crypto.hkdfSync('sha256', config.session.secret, 'bytezone', 'totp-secret', 32)
);

// ---------------------------------------------------------------------------
// Base32 + šifrovanie
// ---------------------------------------------------------------------------

function base32Encode(buf) {
  let bits = '';
  for (const byte of buf) bits += byte.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) || [])
    .map((chunk) => ALPHABET[parseInt(chunk.padEnd(5, '0'), 2)])
    .join('');
}

function base32Decode(str) {
  let bits = '';
  for (const ch of str.replace(/=+$/, '').toUpperCase()) {
    const idx = ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Neplatný base32 kľúč');
    bits += idx.toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) || []).map((b) => parseInt(b, 2)));
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

/** null ak sa kľúč nedá dešifrovať (napr. po zmene SESSION_SECRET). */
function decrypt(payload) {
  try {
    const [iv, tag, data] = String(payload)
      .split('.')
      .map((p) => Buffer.from(p, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Kódy
// ---------------------------------------------------------------------------

function codeForStep(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const value = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(value).padStart(DIGITS, '0');
}

/** Vráti číslo kroku, ktorému kód zodpovedá, alebo null. */
function matchStep(secret, code, { now = Date.now(), afterStep = -1 } = {}) {
  const clean = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const current = Math.floor(now / 1000 / STEP_SECONDS);
  for (let step = current - WINDOW; step <= current + WINDOW; step++) {
    if (step <= afterStep) continue;
    if (crypto.timingSafeEqual(Buffer.from(codeForStep(secret, step)), Buffer.from(clean))) {
      return step;
    }
  }
  return null;
}

const generateSecret = () => base32Encode(crypto.randomBytes(20));

function otpauthUrl(secret, accountName) {
  const issuer = config.app.name;
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`;
}

const qrDataUrl = (secret, accountName) =>
  QRCode.toDataURL(otpauthUrl(secret, accountName), { margin: 1, width: 220 });

// ---------------------------------------------------------------------------
// Záložné kódy
// ---------------------------------------------------------------------------

const hashRecovery = (userId, code) =>
  crypto
    .createHmac('sha256', 'recovery:' + userId)
    .update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .digest('hex');

/** Nahradí všetky záložné kódy novými a vráti ich (zobrazia sa len raz). */
async function regenerateRecoveryCodes(userId, trx = db) {
  const codes = Array.from({ length: RECOVERY_CODES }, () =>
    base32Encode(crypto.randomBytes(10)).slice(0, 16).match(/.{4}/g).join('-')
  );
  await trx('user_recovery_codes').where('user_id', userId).del();
  await trx('user_recovery_codes').insert(
    codes.map((c) => ({ user_id: userId, code_hash: hashRecovery(userId, c) }))
  );
  return codes;
}

// ---------------------------------------------------------------------------
// Účet
// ---------------------------------------------------------------------------

const isEnabled = (user) => Boolean(user && user.totp_enabled_at);

/** Zapne 2FA a vráti záložné kódy; null ak kód nesedí. */
async function enable(userId, secret, code) {
  const step = matchStep(secret, code);
  if (step === null) return null;
  return db.transaction(async (trx) => {
    await trx('users').where('id', userId).update({
      totp_secret: encrypt(secret),
      totp_enabled_at: new Date(),
      totp_last_step: step,
    });
    return regenerateRecoveryCodes(userId, trx);
  });
}

async function disable(userId) {
  await db.transaction(async (trx) => {
    await trx('users')
      .where('id', userId)
      .update({ totp_secret: null, totp_enabled_at: null, totp_last_step: null });
    await trx('user_recovery_codes').where('user_id', userId).del();
  });
}

async function tooManyFailures(userId) {
  const row = await db('login_attempts')
    .where({ identifier: `2fa:${userId}`, success: false })
    .where('attempted_at', '>', new Date(Date.now() - FAILURE_WINDOW_MS))
    .count({ c: '*' })
    .first();
  return Number(row.c) >= MAX_FAILURES;
}

/**
 * Overí kód z aplikácie alebo záložný kód. Každý kód platí len raz.
 * @returns {Promise<'ok'|'invalid'|'locked'>}
 */
async function verify(user, code) {
  if (await tooManyFailures(user.id)) return 'locked';

  let ok = false;
  const secret = decrypt(user.totp_secret);
  const step =
    secret && matchStep(secret, code, { afterStep: Number(user.totp_last_step ?? -1) });
  if (step) {
    // podmienka v UPDATE zabráni použiť ten istý kód dvoma súbežnými požiadavkami
    const updated = await db('users')
      .where('id', user.id)
      .where((qb) => qb.whereNull('totp_last_step').orWhere('totp_last_step', '<', step))
      .update({ totp_last_step: step });
    ok = updated === 1;
  } else if (/[a-z]/i.test(String(code || ''))) {
    const removed = await db('user_recovery_codes')
      .where({ user_id: user.id, code_hash: hashRecovery(user.id, code) })
      .del();
    ok = removed === 1;
  }

  await db('login_attempts').insert({ identifier: `2fa:${user.id}`, ip: null, success: ok });
  return ok ? 'ok' : 'invalid';
}

module.exports = {
  isEnabled,
  enable,
  disable,
  verify,
  regenerateRecoveryCodes,
  generateSecret,
  qrDataUrl,
  encrypt,
  decrypt,
  codeForStep,
  matchStep,
};

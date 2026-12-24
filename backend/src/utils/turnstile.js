/**
 * Cloudflare Turnstile — ochrana formulárov pred botmi.
 * Bez kľúčov v .env je vypnutá a formuláre fungujú ako doteraz.
 */

'use strict';

const config = require('../../../config');
const log = require('../logger');
const { requestJson } = require('./http');
const { getClientIp } = require('./ip-hash');

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const isEnabled = () => Boolean(config.turnstile.siteKey && config.turnstile.secretKey);

/** Overí token z formulára. Vypnutý Turnstile vždy prejde. */
async function verify(req) {
  if (!isEnabled()) return true;
  const token = req.body && req.body['cf-turnstile-response'];
  if (typeof token !== 'string' || !token || token.length > 2048) return false;

  try {
    const result = await requestJson('Turnstile', VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: config.turnstile.secretKey,
        response: token,
        remoteip: getClientIp(req),
      }),
    });
    if (!result.success) log.info('turnstile rejected', { codes: result['error-codes'] });
    return Boolean(result.success);
  } catch (err) {
    // Výpadok Cloudflare nesmie vypnúť ochranu — formulár vypíše chybu
    log.error('turnstile verification failed', { err: err.message });
    return false;
  }
}

const ERROR_MESSAGE = 'Overenie, že nie si robot, zlyhalo. Skús to prosím znova.';

module.exports = { isEnabled, verify, ERROR_MESSAGE };

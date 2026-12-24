'use strict';

/**
 * Normalizuje a validuje URL pre použitie v href.
 * - Povolí: http(s) URL, relatívne URL (začínajúce '/')
 * - Odstráni nebezpečné schémy: javascript:, data:, vbscript: → vráti null
 * - Markdown [text](url) → vytiahne url
 * - URL bez schémy → predpokladá https://
 *
 * @param {string} raw
 * @param {number} [maxLength]
 * @returns {string|null}
 */
function safeExternalUrl(raw, maxLength = 500) {
  let url = String(raw || '')
    .trim()
    .slice(0, maxLength);
  if (!url) return null;

  // markdown [text](url) → url
  const md = url.match(/\]\((https?:\/\/[^)]+)\)/);
  if (md) url = md[1];

  // relatívny interný odkaz
  if (url.startsWith('/')) return /^\/[/\\]/.test(url) ? null : url;

  // ak má schému, povoľ len http/https
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    if (!/^https?:\/\//i.test(url)) return null;
    return url;
  }

  // bez schémy → https
  return 'https://' + url;
}

/**
 * Overí adresu na presmerovanie po prihlásení (ochrana pred open redirect).
 * Prejde len cesta na tomto webe — nie `//host`, `/\\host` ani riadiace znaky,
 * ktoré prehliadače pri parsovaní zahadzujú alebo menia na lomku.
 *
 * @param {*} value             hodnota z ?next=
 * @param {object} opts
 * @param {string} opts.fallback
 * @param {string} [opts.prefix]  povinný začiatok cesty (napr. '/admin/')
 * @param {string[]} [opts.deny]  cesty, na ktoré sa nevraciame (login, logout…)
 */
function safeNextUrl(value, { fallback = '/', prefix = '/', deny = [] } = {}) {
  if (typeof value !== 'string' || !value.startsWith('/')) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback;

  const origin = 'http://local.invalid';
  let url;
  try {
    url = new URL(value, origin);
  } catch {
    return fallback;
  }
  if (url.origin !== origin || url.pathname.startsWith('//')) return fallback;
  if (!url.pathname.startsWith(prefix)) return fallback;
  if (deny.some((d) => url.pathname === d || url.pathname.startsWith(d + '/'))) return fallback;
  return url.pathname + url.search + url.hash;
}

module.exports = { safeExternalUrl, safeNextUrl };

/**
 * Google PageSpeed Insights a Search Console — čísla pre stránku Štatistiky.
 *
 * Volá ich cron raz denne a výsledok uloží do `integration_cache`, takže
 * dashboard nikdy nečaká na Google.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');

const db = require('../db');
const log = require('../logger');
const config = require('../../../config');
const { requestJson } = require('../utils/http');
const { localDate } = require('../utils/time');

const { pageSpeedApiKey, serviceAccountFile, searchConsoleSite } = config.google;

const pageSpeedEnabled = () => Boolean(pageSpeedApiKey && config.app.baseUrl);
const searchConsoleEnabled = () => Boolean(serviceAccountFile && searchConsoleSite);

async function store(key, payload, error = null) {
  const row = { key, error, fetched_at: new Date() };
  if (payload) row.payload = JSON.stringify(payload);
  await db('integration_cache')
    .insert(row)
    .onConflict('key')
    .merge(payload ? ['payload', 'error', 'fetched_at'] : ['error', 'fetched_at']);
}

// ---------------------------------------------------------------------------
// PageSpeed Insights
// ---------------------------------------------------------------------------

/** Z odpovede vyberie dáta reálnych návštevníkov, inak laboratórne meranie. */
function parsePageSpeed(data) {
  const lab = data.lighthouseResult || {};
  const audits = lab.audits || {};
  const field = data.loadingExperience?.metrics || {};
  const score = lab.categories?.performance?.score;
  const pick = (fieldKey, auditKey, scale = 1) => {
    if (field[fieldKey]) return field[fieldKey].percentile * scale;
    const value = auditKey && audits[auditKey]?.numericValue;
    return typeof value === 'number' ? value : null;
  };
  return {
    score: typeof score === 'number' ? Math.round(score * 100) : null,
    lcpMs: pick('LARGEST_CONTENTFUL_PAINT_MS', 'largest-contentful-paint'),
    inpMs: pick('INTERACTION_TO_NEXT_PAINT', null),
    cls: pick('CUMULATIVE_LAYOUT_SHIFT_SCORE', 'cumulative-layout-shift', 0.01),
    fromVisitors: Object.keys(field).length > 0,
  };
}

async function fetchPageSpeed() {
  const params = new URLSearchParams({
    url: config.app.baseUrl + '/',
    strategy: 'mobile',
    category: 'performance',
    key: pageSpeedApiKey,
  });
  const data = await requestJson(
    'PageSpeed',
    'https://www.googleapis.com/pagespeedonline/v5/runPagespeed?' + params,
    { timeoutMs: 120_000 }
  );
  return parsePageSpeed(data);
}

// ---------------------------------------------------------------------------
// Search Console (servisný účet → JWT → access token)
// ---------------------------------------------------------------------------

function signJwt({ client_email: email, private_key: key }, now = Math.floor(Date.now() / 1000)) {
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const body =
    encode({ alg: 'RS256', typ: 'JWT' }) +
    '.' +
    encode({
      iss: email,
      scope: 'https://www.googleapis.com/auth/webmasters.readonly',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    });
  return body + '.' + crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url');
}

async function fetchKeywords() {
  const account = JSON.parse(await fs.readFile(serviceAccountFile, 'utf8'));
  const { access_token: token } = await requestJson(
    'Google OAuth',
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signJwt(account),
      }),
    }
  );

  // Search Console má dáta s oneskorením 2–3 dni
  const day = 86_400_000;
  const data = await requestJson(
    'Search Console',
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(searchConsoleSite)}/searchAnalytics/query`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        startDate: localDate(new Date(Date.now() - 31 * day)),
        endDate: localDate(new Date(Date.now() - 3 * day)),
        dimensions: ['query'],
        rowLimit: 10,
      }),
    }
  );
  return (data.rows || []).map((r) => ({
    query: r.keys[0],
    clicks: r.clicks,
    impressions: r.impressions,
    position: Math.round(r.position * 10) / 10,
  }));
}

// ---------------------------------------------------------------------------

async function refreshOne(key, fetcher) {
  try {
    await store(key, await fetcher());
    log.info(`google:${key} refreshed`);
  } catch (err) {
    log.warn(`google:${key} failed`, { err: err.message });
    await store(key, null, err.message.slice(0, 500));
  }
}

async function refresh() {
  if (pageSpeedEnabled()) await refreshOne('pagespeed', fetchPageSpeed);
  if (searchConsoleEnabled()) await refreshOne('keywords', fetchKeywords);
}

module.exports = { refresh, pageSpeedEnabled, searchConsoleEnabled, parsePageSpeed, signJwt };

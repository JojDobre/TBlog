/**
 * Nastavenia webu (tabuľka `settings`) s krátkou cache.
 *
 *   const settings = await load();
 *   settings.site_title, settings.articles_per_page…
 *
 * Pri nastaveniach typu *_media_id sa doplní aj cesta k obrázku
 * (napr. site_logo_media_id → site_logo_path).
 */

'use strict';

const db = require('../db');
const log = require('../logger');
const config = require('../../../config');

const TTL_MS = 60_000;

let cached = null;
let cachedAt = 0;

function parseValue({ value, value_type: type }) {
  if (type === 'int') return value ? parseInt(value, 10) : null;
  if (type === 'bool') return value === '1';
  return value || '';
}

async function load() {
  if (cached && Date.now() - cachedAt < TTL_MS) return cached;
  try {
    const rows = await db('settings').select('key', 'value', 'value_type');
    const settings = Object.fromEntries(rows.map((r) => [r.key, parseValue(r)]));

    const mediaKeys = rows.map((r) => r.key).filter((k) => k.endsWith('_media_id') && settings[k]);
    if (mediaKeys.length > 0) {
      const media = await db('media')
        .whereIn(
          'id',
          mediaKeys.map((k) => settings[k])
        )
        .select('id', 'original_path');
      const paths = new Map(media.map((m) => [Number(m.id), m.original_path]));
      for (const k of mediaKeys) {
        settings[k.replace(/_media_id$/, '_path')] = paths.get(settings[k]) || null;
      }
    }

    cached = settings;
    cachedAt = Date.now();
  } catch (err) {
    log.warn('settings load failed', { err: err.message });
  }
  return cached || {};
}

/** Zavolaj po každej zmene nastavení. */
function clear() {
  cached = null;
}

/** Kladné celé číslo z nastavení, orezané na rozumný rozsah. */
function intSetting(settings, key, fallback, max = 100) {
  const n = Number(settings && settings[key]);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

const siteName = (settings) => (settings && settings.site_title) || config.app.name;

module.exports = { load, clear, intSetting, siteName };

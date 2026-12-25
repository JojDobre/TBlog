/**
 * Banner loader utility
 *
 * Načíta aktívne bannery pre danú pozíciu (alebo viacero pozícií).
 * Ak je na pozícii viac bannerov, vyberie náhodný.
 */

'use strict';

const db = require('../db');

/** Podľa verzie databázy príde JSON stĺpec ako text alebo už ako objekt. */
function parseTemplateData(value) {
  if (typeof value !== 'string') return value || {};
  try {
    return JSON.parse(value) || {};
  } catch {
    return {};
  }
}

/** Rozparsuje dáta šablón a k ID obrázka produktu doplní jeho cestu. */
async function prepareBanners(banners) {
  for (const b of banners) b._td = parseTemplateData(b.template_data);
  const ids = banners.map((b) => Number(b._td.product_media_id)).filter((id) => id > 0);
  if (ids.length === 0) return banners;
  const rows = await db('media').whereIn('id', ids).select('id', 'medium_path', 'original_path');
  const paths = new Map(rows.map((m) => [Number(m.id), m.medium_path || m.original_path]));
  for (const b of banners) b._td.product_image = paths.get(Number(b._td.product_media_id)) || null;
  return banners;
}

/**
 * Načíta 1 náhodný aktívny banner pre danú pozíciu.
 *
 * @param {string} positionKey — kľúč pozície (napr. 'home_in_feed', 'article_sidebar')
 * @returns {object|null}
 */
async function getRandomBanner(positionKey) {
  const now = new Date();

  const rows = await db('banners')
    .join('banner_placements', 'banners.id', 'banner_placements.banner_id')
    .join('banner_positions', 'banner_placements.position_id', 'banner_positions.id')
    .leftJoin('media', 'banners.image_media_id', 'media.id')
    .where('banner_positions.key', positionKey)
    .where('banners.status', 'active')
    .where(function () {
      this.whereNull('banners.starts_at').orWhere('banners.starts_at', '<=', now);
    })
    .where(function () {
      this.whereNull('banners.ends_at').orWhere('banners.ends_at', '>', now);
    })
    .select('banners.*', 'media.thumbnail_path', 'media.original_path');

  if (rows.length === 0) return null;

  // Náhodný výber
  const banner = rows[Math.floor(Math.random() * rows.length)];
  await prepareBanners([banner]);
  return banner;
}

/**
 * Načíta bannery pre viacero pozícií naraz (1 query, zoskupí podľa pozície).
 *
 * @param {string[]} positionKeys — pole kľúčov pozícií
 * @returns {Object<string, object|null>} — mapa { positionKey: banner|null }
 */
async function getBannersForPositions(positionKeys) {
  if (!positionKeys || positionKeys.length === 0) return {};

  const now = new Date();

  const rows = await db('banners')
    .join('banner_placements', 'banners.id', 'banner_placements.banner_id')
    .join('banner_positions', 'banner_placements.position_id', 'banner_positions.id')
    .leftJoin('media', 'banners.image_media_id', 'media.id')
    .whereIn('banner_positions.key', positionKeys)
    .where('banners.status', 'active')
    .where(function () {
      this.whereNull('banners.starts_at').orWhere('banners.starts_at', '<=', now);
    })
    .where(function () {
      this.whereNull('banners.ends_at').orWhere('banners.ends_at', '>', now);
    })
    .select(
      'banners.*',
      'media.thumbnail_path',
      'media.original_path',
      'banner_positions.key as position_key'
    );

  // Zoskup podľa pozície
  const grouped = {};
  for (const key of positionKeys) {
    grouped[key] = [];
  }
  for (const row of rows) {
    if (!grouped[row.position_key]) grouped[row.position_key] = [];
    grouped[row.position_key].push(row);
  }

  // Vyber náhodný pre každú pozíciu
  const result = {};
  for (const key of positionKeys) {
    const list = grouped[key] || [];
    if (list.length === 0) {
      result[key] = null;
    } else {
      const banner = list[Math.floor(Math.random() * list.length)];
      result[key] = banner;
    }
  }
  await prepareBanners(Object.values(result).filter(Boolean));

  return result;
}

module.exports = {
  getRandomBanner,
  getBannersForPositions,
  prepareBanners,
};

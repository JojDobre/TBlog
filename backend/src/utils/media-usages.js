/**
 * Media usages tracking  (Phase 5.5)
 *
 * `media_usages` je index kde sa každé médium používa. Pri uložení článku
 * synchronizujeme jeho riadky:
 *   - cover_media_id   → usage_type='article_cover'
 *   - og_image_media_id → usage_type='og_image'
 *   - všetky bloky s obrázkom → usage_type='article_block'
 *
 * Strategy: replace — pri save najprv DELETE všetkých riadkov pre daný
 * article_id, potom INSERT nových.
 *
 * Volá sa v rovnakej transakcii ako article update, aby buď oboje alebo nič.
 */

'use strict';

/** Všetky hodnoty kľúčov *media_id / *media_ids kdekoľvek v JSON obsahu. */
function collectMediaIds(node, out = []) {
  if (Array.isArray(node)) {
    node.forEach((n) => collectMediaIds(n, out));
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (/media_ids?$/.test(key)) {
        for (const id of [].concat(value)) if (Number(id) > 0) out.push(Number(id));
      } else {
        collectMediaIds(value, out);
      }
    }
  }
  return out;
}

/**
 * Synchronizuje media_usages pre článok.
 *
 * @param {Knex.Transaction} trx
 * @param {Number} articleId
 * @param {Object} opts
 *   - coverMediaId        — number|null
 *   - ogImageMediaId      — number|null
 *   - blocks              — pole content blokov (extrahuje image/gallery IDs)
 */
async function syncArticleMediaUsages(trx, articleId, { coverMediaId, ogImageMediaId, blocks }) {
  // 1. Delete all existing usages for this article
  await trx('media_usages').where('article_id', articleId).del();

  // 2. Build new rows
  const rows = [];
  if (coverMediaId) {
    rows.push({
      media_id: coverMediaId,
      usage_type: 'article_cover',
      article_id: articleId,
    });
  }
  if (ogImageMediaId) {
    rows.push({
      media_id: ogImageMediaId,
      usage_type: 'og_image',
      article_id: articleId,
    });
  }

  // Block images — dedup per (media_id), pretože jeden image môže byť v
  // článku len raz v indexe (jeden image = jeden riadok); ak je v dvoch
  // blokoch, stačí jeden záznam.
  const wanted = [...new Set(collectMediaIds(blocks))];
  // Zmazané médium by inak zhodilo uloženie článku na cudzom kľúči
  const blockIds = wanted.length ? await trx('media').whereIn('id', wanted).pluck('id') : [];
  for (const mid of blockIds) {
    rows.push({
      media_id: mid,
      usage_type: 'article_block',
      article_id: articleId,
    });
  }

  // 3. Insert (ak je čo)
  if (rows.length > 0) {
    await trx('media_usages').insert(rows);
  }
}

// Stĺpce, ktoré ukazujú priamo na médium
const MEDIA_COLUMNS = [
  ['articles', 'cover_media_id'],
  ['articles', 'og_image_media_id'],
  ['users', 'avatar_media_id'],
  ['banners', 'image_media_id'],
  ['rankings', 'cover_media_id'],
  ['ranking_items', 'cover_media_id'],
  ['ranking_criterion_options', 'icon_media_id'],
  ['messages', 'image_media_id'],
];

/**
 * Koľkokrát sa médiá používajú kdekoľvek na webe (články, bannery, stránky,
 * rebríčky, avatary, šablóny). S `deep` prejde aj obsah všetkých článkov, lebo
 * staršie články môžu mať v indexe len časť blokov.
 * @returns {Promise<Map<number, number>>} id média → počet použití
 */
async function countMediaUsages(db, mediaIds, { deep = false } = {}) {
  const counts = new Map(mediaIds.map((id) => [Number(id), 0]));
  if (!mediaIds.length) return counts;
  const add = (id, n) =>
    counts.has(Number(id)) && counts.set(Number(id), counts.get(Number(id)) + n);

  const [direct, contents] = await Promise.all([
    Promise.all(
      [['media_usages', 'media_id'], ...MEDIA_COLUMNS].map(([table, column]) =>
        db(table).whereIn(column, mediaIds).groupBy(column).select({ id: column }).count({ c: '*' })
      )
    ),
    Promise.all([
      db('banners').whereNotNull('template_data').pluck('template_data'),
      db('pages').pluck('content'),
      db('article_templates').pluck('blocks_json'),
      deep ? db('articles').pluck('content') : [],
    ]),
  ]);
  const settings = await db('settings').where('key', 'like', '%media_id').pluck('value');
  for (const id of settings) add(id, 1);
  for (const row of direct.flat()) add(row.id, Number(row.c));
  for (const raw of contents.flat()) {
    let data = raw;
    if (typeof raw === 'string') {
      try {
        data = JSON.parse(raw);
      } catch {
        continue;
      }
    }
    for (const id of new Set(collectMediaIds(data))) add(id, 1);
  }
  return counts;
}

module.exports = {
  countMediaUsages,
  collectMediaIds,
  syncArticleMediaUsages,
};

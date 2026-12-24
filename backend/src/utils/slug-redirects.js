/**
 * Presmerovania po zmene adresy (slug) článku, stránky, rebríčka či taxonómie.
 *
 *   await recordSlugChange('article', id, oldSlug, newSlug);
 *   if (!article) return redirectOldSlug(req, res, next, 'article', slug);
 */

'use strict';

const db = require('../db');

const TYPES = {
  article: { table: 'articles', path: '/clanok/', where: { status: 'published' } },
  page: { table: 'pages', path: '/', where: { status: 'published' } },
  ranking: { table: 'rankings', path: '/rebricky/', where: { status: 'active' } },
  category: { table: 'categories', path: '/kategorie/' },
  tag: { table: 'tags', path: '/tag/' },
  rubric: { table: 'rubrics', path: '/rubrika/' },
};

async function recordSlugChange(type, id, oldSlug, newSlug, trx = db) {
  if (!oldSlug || !newSlug || oldSlug === newSlug) return;
  // Nová adresa už patrí živému obsahu, staré presmerovanie z nej zrušíme
  await trx('slug_redirects').where({ entity_type: type, old_slug: newSlug }).del();
  await trx('slug_redirects')
    .insert({ entity_type: type, old_slug: oldSlug, entity_id: id })
    .onConflict(['entity_type', 'old_slug'])
    .merge(['entity_id']);
}

/** 301 na aktuálnu adresu, alebo pokračuje na 404. */
async function redirectOldSlug(req, res, next, type, slug) {
  const { table, path, where = {} } = TYPES[type];
  const target = await db('slug_redirects as r')
    .join(`${table} as t`, 't.id', 'r.entity_id')
    .where({ 'r.entity_type': type, 'r.old_slug': String(slug).slice(0, 255) })
    .where(Object.fromEntries(Object.entries(where).map(([k, v]) => ['t.' + k, v])))
    .first('t.slug');
  if (!target || target.slug === slug) return next();
  const query = req.originalUrl.split('?')[1];
  return res.redirect(301, path + encodeURIComponent(target.slug) + (query ? '?' + query : ''));
}

module.exports = { recordSlugChange, redirectOldSlug };

/**
 * Admin — affiliate feedy obchodov  (mounted at /admin/feeds)
 *
 * GET  /            — zoznam feedov a nájdených cien
 * POST /            — pridanie feedu
 * POST /sync        — synchronizácia hneď
 * POST /:id/toggle  — zapnutie / vypnutie
 * POST /:id/delete
 */

'use strict';

const express = require('express');

const db = require('../db');
const log = require('../logger');
const cache = require('../utils/cache');
const affiliateFeeds = require('../integrations/affiliate-feeds');
const { requireAuth, requireRole } = require('../middleware/auth');
const { generateToken } = require('../middleware/csrf');

const router = express.Router();
router.use(requireAuth());
router.use(requireRole('admin'));

const back = (res, params) => res.redirect('/admin/feeds?' + new URLSearchParams(params));

async function renderList(req, res, { status = 200, error = null, form = {} } = {}) {
  const [feeds, offers] = await Promise.all([
    db('affiliate_feeds').orderBy('shop_name'),
    db('affiliate_offers as o')
      .join('affiliate_feeds as f', 'o.feed_id', 'f.id')
      .orderBy('o.product_name')
      .orderBy('o.price')
      .limit(200)
      .select('o.ean', 'o.product_name', 'o.price', 'o.currency', 'o.updated_at', 'f.shop_name'),
  ]);
  res.status(status).render('admin/feeds/index', {
    title: 'Ceny z obchodov',
    currentPath: '/admin/feeds',
    pageTitle: 'Ceny z obchodov',
    feeds,
    offers: offers.map((o) => ({
      ...o,
      priceText: affiliateFeeds.formatPrice({ ...o, price: Number(o.price) }),
    })),
    form,
    flash: { success: req.query.success || null, err: error || req.query.err || null },
    csrfToken: generateToken(req, res),
  });
}

router.get('/', async (req, res, next) => {
  try {
    await renderList(req, res);
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const form = {
      shop_name: String(req.body.shop_name || '').trim(),
      feed_url: String(req.body.feed_url || '').trim(),
    };
    let error = null;
    if (!form.shop_name || form.shop_name.length > 120) error = 'Zadaj názov obchodu.';
    else if (form.feed_url.length > 1000) error = 'Adresa feedu je príliš dlhá.';
    else {
      try {
        affiliateFeeds.assertFeedUrl(form.feed_url);
      } catch (err) {
        error = err.message;
      }
    }
    if (error) return await renderList(req, res, { status: 400, error, form });

    const [id] = await db('affiliate_feeds').insert(form);
    log.info('affiliate feed created', { id, userId: req.user.id });
    return back(res, { success: 'Feed je pridaný. Ceny načítaš tlačidlom Aktualizovať ceny.' });
  } catch (err) {
    return next(err);
  }
});

router.post('/sync', (req, res) => {
  // Veľký feed sa sťahuje minúty, stránka naňho nečaká
  affiliateFeeds
    .syncAll()
    .catch((err) => log.error('affiliate sync failed', { err: err.message, stack: err.stack }));
  back(res, { success: 'Ceny sa aktualizujú. O chvíľu stránku obnov.' });
});

router.post('/:id/toggle', async (req, res, next) => {
  try {
    await db('affiliate_feeds')
      .where('id', Number(req.params.id) || 0)
      .update({ is_active: db.raw('NOT is_active') });
    cache.delPrefix('offers:');
    back(res, { success: 'Uložené.' });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/delete', async (req, res, next) => {
  try {
    const id = Number(req.params.id) || 0;
    await db('affiliate_feeds').where('id', id).del();
    cache.delPrefix('offers:');
    log.info('affiliate feed deleted', { id, userId: req.user.id });
    back(res, { success: 'Feed aj jeho ceny sú zmazané.' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

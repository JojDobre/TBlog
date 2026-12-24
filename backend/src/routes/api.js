/**
 * API routes  (mounted at /api)
 *
 * Phase 9 — article search for ranking autocomplete
 *
 * GET /api/articles/search?q=...  — hľadá published články, max 10 výsledkov
 */

'use strict';

const express = require('express');
const { loadArticleRankings } = require('../utils/article-rankings');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

router.use(requireAuth());
router.use(requireRole('admin', 'editor'));

router.get('/articles/search', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ results: [] });

    const rows = await db('articles')
      .leftJoin('media', 'articles.cover_media_id', 'media.id')
      .where(function () {
        this.where('articles.title', 'like', `%${q}%`).orWhere('articles.slug', 'like', `%${q}%`);
      })
      .whereIn('articles.status', ['published', 'draft'])
      .select(
        'articles.id',
        'articles.title',
        'articles.slug',
        'articles.type',
        'articles.status',
        'media.thumbnail_path as cover_thumb'
      )
      .orderBy('articles.updated_at', 'desc')
      .limit(10);

    res.json({ results: rows });
  } catch (err) {
    next(err);
  }
});

// Zoznam aktívnych rebríčkov (pre select v article editore)
router.get('/rankings', async (req, res, next) => {
  try {
    const rows = await db('rankings')
      .where('status', 'active')
      .orderBy('name')
      .select('id', 'name', 'slug');
    res.json({ rankings: rows });
  } catch (err) {
    next(err);
  }
});

// Kritériá rebríčka
router.get('/rankings/:id/criteria', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const criteria = await db('ranking_criteria')
      .where('ranking_id', id)
      .orderBy('display_order')
      .select('id', 'name', 'field_type', 'unit', 'is_filterable', 'is_total');
    res.json({ criteria });
  } catch (err) {
    next(err);
  }
});

// Rebríčky, v ktorých je článok (s hodnotami)
router.get('/articles/:id/rankings', async (req, res, next) => {
  try {
    res.json({ rankings: await loadArticleRankings(Number(req.params.id) || 0) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

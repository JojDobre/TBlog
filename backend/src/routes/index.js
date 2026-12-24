/**
 * Routes index  (Phase 6.1 — homepage frontend)
 *
 * Pridané: homepage route načíta reálne dáta z DB.
 */

'use strict';

const express = require('express');

const adminRouter = require('./admin');
const adminMediaRouter = require('./admin-media');
const adminRubricsRouter = require('./admin-rubrics');
const adminTagsRouter = require('./admin-tags');
const adminCategoriesRouter = require('./admin-categories');
const adminArticlesRouter = require('./admin-articles');
const rankingRoutes = require('./ranking-routes');
const adminRankingsRouter = require('./admin-rankings');
const adminCommentsRouter = require('./admin-comments');
const adminPagesRouter = require('./admin-pages');
const adminMessagesRouter = require('./admin-messages');
const adminUsersRouter = require('./admin-users');
const adminNewsletterRouter = require('./admin-newsletter');
const adminBannersRouter = require('./admin-banners');
const adminTemplatesRouter = require('./admin-templates');
const apiCommentsRouter = require('./api-comments');
const apiMessagesRouter = require('./api-messages');
const apiBannersRouter = require('./api-banners');
const apiNotificationsRouter = require('./api-notifications');
const apiBookmarksRouter = require('./api-bookmarks');
const apiRouter = require('./api');
const blockRenderer = require('../utils/block-renderer');
const pageRenderer = require('../utils/page-renderer');
const bannerLoader = require('../utils/banner-loader');
const messagesRouter = require('./messages');
const newsletterRouter = require('./newsletter');
const authRouter = require('./auth');
const profileRouter = require('./profile');
const healthRouter = require('./health');
const twoFactorRouter = require('./two-factor');
const adminFeedsRouter = require('./admin-feeds');
const { redirectOldSlug } = require('../utils/slug-redirects');
const siteSettings = require('../utils/settings');
const turnstile = require('../utils/turnstile');
const search = require('../utils/search');
const { applyOffersToBlocks } = require('../integrations/affiliate-feeds');
const { hashRequestIp } = require('../utils/ip-hash');
const { apiLimiter } = require('../middleware/rate-limits');
const rateLimit = require('express-rate-limit');
const config = require('../../../config');
const seo = require('../utils/seo');
const db = require('../db');
const log = require('../logger');
const cache = require('../utils/cache');

const DEFAULT_DESCRIPTION =
  'Nezávislý tech magazín — novinky, recenzie a rebríčky zo sveta technológií.';

const router = express.Router();

// Špecifické admin prefixy
router.use('/admin/media', adminMediaRouter);
router.use('/admin/rubrics', adminRubricsRouter);
router.use('/admin/tags', adminTagsRouter);
router.use('/admin/categories', adminCategoriesRouter);
router.use('/admin/rankings', adminRankingsRouter);
router.use('/admin/articles', adminArticlesRouter);
router.use('/admin/comments', adminCommentsRouter);
router.use('/admin/pages', adminPagesRouter);
router.use('/admin/messages', adminMessagesRouter);
router.use('/admin/users', adminUsersRouter);
router.use('/admin/banners', adminBannersRouter);
router.use('/admin/templates', adminTemplatesRouter);
router.use('/admin/newsletter', adminNewsletterRouter);
router.use('/admin/feeds', adminFeedsRouter);
router.use('/admin', adminRouter);
router.use('/api', apiLimiter);
router.use('/api/messages', apiMessagesRouter);
router.use('/api/notifications', apiNotificationsRouter);
router.use('/api/comments', apiCommentsRouter);
router.use('/api/banners', apiBannersRouter);
// Neutrálny alias — /api/banners blokujú adblocky
router.use('/api/pulse', apiBannersRouter);
router.use('/api/bookmarks', apiBookmarksRouter);

router.use('/health', healthRouter);
// newsletterRouter má verejné /api/newsletter/*, preto musí byť PRED apiRouter,
// ktorý celé /api zamyká pre redakciu
router.use('/', newsletterRouter);
router.use('/api', apiRouter);
router.use('/', rankingRoutes);
router.use('/', twoFactorRouter);
router.use('/', authRouter);
router.use('/', profileRouter);
router.use('/spravy', messagesRouter);

// ---------------------------------------------------------------------------
// SEARCH
// ---------------------------------------------------------------------------
router.get('/hladaj', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const type = req.query.type || null;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = 12;
    const offset = (page - 1) * perPage;

    let results = [];
    let totalResults = 0;
    let totalPages = 1;

    if (q.length >= 2) {
      const base = db('articles')
        .leftJoin('users', 'articles.author_id', 'users.id')
        .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
        .leftJoin('media', 'articles.cover_media_id', 'media.id')
        .where('articles.status', 'published');

      if (type === 'article' || type === 'review') base.where('articles.type', type);

      // Fulltext hľadá od začiatku slova; ak nič nenájde, skúsime aj stred slova
      let qb;
      for (const mode of ['fulltext', 'like']) {
        qb = search.applySearch(base.clone(), q, mode);
        const countRow = await qb.clone().count({ c: '*' }).first();
        totalResults = Number(countRow.c);
        if (totalResults > 0) break;
      }
      totalPages = Math.max(1, Math.ceil(totalResults / perPage));

      const rows = await search
        .orderByRelevance(qb.clone(), q)
        .select(
          'articles.id',
          'articles.title',
          'articles.slug',
          'articles.excerpt',
          'articles.type',
          'articles.published_at',
          'articles.view_count',
          'articles.read_time_min',
          'users.nickname as author_name',
          'author_media.thumbnail_path as author_avatar',
          'media.thumbnail_path as cover_thumb',
          'media.medium_path as cover_medium'
        )
        .limit(perPage)
        .offset(offset);

      // Category names
      const ids = rows.map((r) => r.id);
      let catMap = new Map();
      if (ids.length > 0) {
        const catRows = await db('article_categories')
          .join('categories', 'article_categories.category_id', 'categories.id')
          .whereIn('article_categories.article_id', ids)
          .where('article_categories.is_primary', 1)
          .select('article_categories.article_id', 'categories.name');
        for (const r of catRows) catMap.set(r.article_id, r.name);
      }

      results = rows.map((a) => ({
        ...a,
        category_name: catMap.get(a.id) || null,
        viewsFormatted:
          a.view_count >= 1000
            ? (a.view_count / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
            : String(a.view_count || 0),
      }));
    }

    // Categories for suggestions
    const categories = await db('categories').select('name', 'slug').orderBy('name').limit(8);

    res.render('search/index', {
      title: q ? 'Hľadanie: ' + q : 'Vyhľadávanie',
      currentPath: '/hladaj',
      description: 'Vyhľadávanie článkov, recenzií a noviniek na ' + config.app.name + '.',
      canonicalUrl: seo.getBaseUrl(req) + '/hladaj',
      metaRobots: 'noindex, follow',
      q,
      type,
      results,
      totalResults,
      totalPages,
      currentPage: page,
      categories,
    });
  } catch (err) {
    log.error('search failed', { err: err.message });
    next(err);
  }
});

// ---------------------------------------------------------------------------
// SHARED: listing helper
// ---------------------------------------------------------------------------
// Prvý článok je na listingu veľký, preto +1 k nastaveniu

async function buildListing(queryBuilder, { page, sort, type }) {
  const perPage = siteSettings.intSetting(await siteSettings.load(), 'articles_per_page', 12) + 1;
  const p = Math.max(1, parseInt(page, 10) || 1);
  const offset = (p - 1) * perPage;

  if (type === 'article' || type === 'review') queryBuilder.where('articles.type', type);

  const countQ = queryBuilder.clone().count({ c: '*' }).first();
  const total = Number((await countQ).c);
  const totalPages = Math.max(1, Math.ceil(total / perPage));

  const orderCol = sort === 'popular' ? 'articles.view_count' : 'articles.published_at';
  const rows = await queryBuilder
    .clone()
    .leftJoin('users', 'articles.author_id', 'users.id')
    .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
    .leftJoin('media', 'articles.cover_media_id', 'media.id')
    .select(
      'articles.id',
      'articles.title',
      'articles.slug',
      'articles.excerpt',
      'articles.type',
      'articles.published_at',
      'articles.view_count',
      'articles.read_time_min',
      'users.nickname as author_name',
      'author_media.thumbnail_path as author_avatar',
      'media.thumbnail_path as cover_thumb',
      'media.medium_path as cover_medium',
      'media.original_path as cover_full'
    )
    .orderBy(orderCol, 'desc')
    .limit(perPage)
    .offset(offset);

  // Enrich with tags
  const ids = rows.map((r) => r.id);
  let tagMap = new Map();
  if (ids.length > 0) {
    const tRows = await db('article_tags')
      .join('tags', 'article_tags.tag_id', 'tags.id')
      .whereIn('article_tags.article_id', ids)
      .select('article_tags.article_id', 'tags.name', 'tags.slug');
    for (const r of tRows) {
      if (!tagMap.has(r.article_id)) tagMap.set(r.article_id, []);
      tagMap.get(r.article_id).push(r);
    }
  }

  // Prvá rubrika každého článku (pre tagy na kartách)
  let rubMap = new Map();
  if (ids.length > 0) {
    const rRows = await db('article_rubrics')
      .join('rubrics', 'article_rubrics.rubric_id', 'rubrics.id')
      .whereIn('article_rubrics.article_id', ids)
      .select('article_rubrics.article_id', 'rubrics.name', 'rubrics.slug');
    for (const r of rRows) {
      if (!rubMap.has(r.article_id)) rubMap.set(r.article_id, { name: r.name, slug: r.slug });
    }
  }

  const articles = rows.map((a) => ({
    ...a,
    tags: tagMap.get(a.id) || [],
    rubric: rubMap.get(a.id) || null,
    readTime: (a.read_time_min || 3) + ' min',
    viewsFormatted:
      a.view_count >= 1000
        ? (a.view_count / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
        : String(a.view_count || 0),
  }));

  return { articles, total, totalPages, currentPage: p };
}

// ---------------------------------------------------------------------------
// CATEGORY listing
// ---------------------------------------------------------------------------
router.get('/kategorie', async (req, res, next) => {
  try {
    // Kategórie s počtom článkov
    const cats = await db('categories')
      .leftJoin(
        db('article_categories')
          .select('category_id')
          .count('* as cnt')
          .groupBy('category_id')
          .as('ac'),
        'categories.id',
        'ac.category_id'
      )
      .select(
        'categories.id',
        'categories.name',
        'categories.slug',
        db.raw('COALESCE(ac.cnt, 0) as count')
      )
      .orderBy('categories.name');

    // Články s filtrom a paginaciou
    const sort = req.query.sort || 'newest';
    const type = req.query.type || null;
    const qb = db('articles').where('articles.status', 'published');
    const banners = await bannerLoader.getBannersForPositions(['category_top']);

    const { articles, total, totalPages, currentPage } = await buildListing(qb, {
      page: req.query.page,
      sort,
      type,
    });

    res.render('listing/browse', {
      title: 'Kategórie & Články',
      currentPath: '/kategorie',
      description: 'Prehľad všetkých kategórií a najnovších článkov na ' + config.app.name + '.',
      ...seo.buildListingSeo(req, '/kategorie'),
      jsonLd: seo.breadcrumbJsonLd(seo.getBaseUrl(req), [
        { name: 'Domov', path: '/' },
        { name: 'Kategórie & Články' },
      ]),
      categories: cats.map((c) => ({
        name: c.name,
        href: '/kategorie/' + c.slug,
        count: Number(c.count),
      })),
      articles,
      totalArticles: total,
      totalPages,
      currentPage,
      currentSort: sort,
      currentType: type,
      baseUrl: '/kategorie',
      banners,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/kategorie/:slug', async (req, res, next) => {
  try {
    const cat = await db('categories').where('slug', req.params.slug).first();
    if (!cat) return redirectOldSlug(req, res, next, 'category', req.params.slug);

    const sort = req.query.sort || 'newest';
    const type = req.query.type || null;
    const qb = db('articles')
      .join('article_categories', 'articles.id', 'article_categories.article_id')
      .where('article_categories.category_id', cat.id)
      .where('articles.status', 'published');

    const { articles, total, totalPages, currentPage } = await buildListing(qb, {
      page: req.query.page,
      sort,
      type,
    });

    const relatedTags = await db('article_tags')
      .join('tags', 'article_tags.tag_id', 'tags.id')
      .join('article_categories', 'article_tags.article_id', 'article_categories.article_id')
      .where('article_categories.category_id', cat.id)
      .select('tags.name', 'tags.slug')
      .groupBy('tags.id', 'tags.name', 'tags.slug')
      .orderByRaw('COUNT(*) DESC')
      .limit(10);

    const banners = await bannerLoader.getBannersForPositions(['category_top']);

    res.render('listing/index', {
      title: cat.name,
      currentPath: '/kategorie/' + cat.slug,
      description:
        cat.description ||
        'Články a recenzie z kategórie ' + cat.name + ' na ' + config.app.name + '.',
      ...seo.buildListingSeo(req, '/kategorie/' + cat.slug),
      jsonLd: seo.breadcrumbJsonLd(seo.getBaseUrl(req), [
        { name: 'Domov', path: '/' },
        { name: 'Kategórie', path: '/kategorie' },
        { name: cat.name },
      ]),
      listingTitle: cat.name,
      listingName: cat.name,
      listingTypeLabel: 'Kategória',
      listingDescription: null,
      listingParentLabel: 'Kategórie',
      listingParentHref: '/kategorie',
      baseUrl: '/kategorie/' + cat.slug,
      articles,
      totalArticles: total,
      totalPages,
      currentPage,
      currentSort: sort,
      currentType: type,
      relatedTags,
      banners,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// RUBRIC listing
// ---------------------------------------------------------------------------
router.get('/rubriky', async (req, res, next) => {
  try {
    const rubs = await db('rubrics')
      .leftJoin(
        db('article_rubrics').select('rubric_id').count('* as cnt').groupBy('rubric_id').as('ar'),
        'rubrics.id',
        'ar.rubric_id'
      )
      .select('rubrics.id', 'rubrics.name', 'rubrics.slug', db.raw('COALESCE(ar.cnt, 0) as count'))
      .orderBy('rubrics.display_order')
      .orderBy('rubrics.name');

    res.render('listing/taxonomy', {
      title: 'Rubriky',
      currentPath: '/rubriky',
      description: 'Obsahové sekcie magazínu ' + config.app.name + '.',
      ...seo.buildListingSeo(req, '/rubriky'),
      jsonLd: seo.breadcrumbJsonLd(seo.getBaseUrl(req), [
        { name: 'Domov', path: '/' },
        { name: 'Rubriky' },
      ]),
      pageTitle: 'Rubriky',
      eyebrow: 'Prehľad',
      subtitle: 'Obsahové sekcie magazínu.',
      taxonomyType: 'rubric',
      items: rubs.map((r) => ({
        name: r.name,
        href: '/rubrika/' + r.slug,
        count: Number(r.count),
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/rubrika/:slug', async (req, res, next) => {
  try {
    const rub = await db('rubrics').where('slug', req.params.slug).first();
    if (!rub) return redirectOldSlug(req, res, next, 'rubric', req.params.slug);

    const isRecenzie = rub.slug === 'recenzie';
    const sort = req.query.sort || 'newest';
    const type = isRecenzie ? null : req.query.type || null;
    const currentTag = req.query.tag || null;
    const qb = db('articles')
      .join('article_rubrics', 'articles.id', 'article_rubrics.article_id')
      .where('article_rubrics.rubric_id', rub.id)
      .where('articles.status', 'published');
    if (currentTag) {
      qb.join('article_tags as ftag', 'articles.id', 'ftag.article_id')
        .join('tags as ft', 'ftag.tag_id', 'ft.id')
        .where('ft.slug', currentTag);
    }

    // Tagy (značky) použité v článkoch rubriky — filter pre rubriku recenzie
    let filterTags = [];
    if (isRecenzie) {
      filterTags = await db('article_tags')
        .join('tags', 'article_tags.tag_id', 'tags.id')
        .join('article_rubrics', 'article_tags.article_id', 'article_rubrics.article_id')
        .join('articles', 'article_tags.article_id', 'articles.id')
        .where('article_rubrics.rubric_id', rub.id)
        .where('articles.status', 'published')
        .groupBy('tags.id', 'tags.name', 'tags.slug')
        .select('tags.name', 'tags.slug')
        .orderBy('tags.name');
    }

    const { articles, total, totalPages, currentPage } = await buildListing(qb, {
      page: req.query.page,
      sort,
      type,
    });

    res.render('listing/index', {
      title: rub.name,
      currentPath: '/rubrika/' + rub.slug,
      description:
        rub.description || 'Články z rubriky ' + rub.name + ' na ' + config.app.name + '.',
      ...seo.buildListingSeo(req, '/rubrika/' + rub.slug),
      jsonLd: seo.breadcrumbJsonLd(seo.getBaseUrl(req), [
        { name: 'Domov', path: '/' },
        { name: 'Rubriky', path: '/rubriky' },
        { name: rub.name },
      ]),
      listingTitle: rub.name,
      listingName: rub.name,
      listingTypeLabel: 'Rubrika',
      listingDescription: null,
      listingParentLabel: 'Rubriky',
      listingParentHref: '/rubriky',
      baseUrl: '/rubrika/' + rub.slug,
      articles,
      totalArticles: total,
      totalPages,
      currentPage,
      currentSort: sort,
      currentType: type,
      relatedTags: [],
      hideTypeFilter: isRecenzie,
      filterTags,
      currentTag,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// TAG listing
// ---------------------------------------------------------------------------
router.get('/tagy', async (req, res, next) => {
  try {
    const tags = await db('tags')
      .leftJoin(
        db('article_tags').select('tag_id').count('* as cnt').groupBy('tag_id').as('at'),
        'tags.id',
        'at.tag_id'
      )
      .select(
        'tags.id',
        'tags.name',
        'tags.slug',
        'tags.color',
        db.raw('COALESCE(at.cnt, 0) as count')
      )
      .orderBy('tags.name');

    res.render('listing/taxonomy', {
      title: 'Tagy',
      currentPath: '/tagy',
      description: 'Všetky tematické značky na ' + config.app.name + '.',
      ...seo.buildListingSeo(req, '/tagy'),
      jsonLd: seo.breadcrumbJsonLd(seo.getBaseUrl(req), [
        { name: 'Domov', path: '/' },
        { name: 'Tagy' },
      ]),
      pageTitle: 'Tagy',
      eyebrow: 'Prehľad',
      subtitle: 'Všetky tematické značky.',
      taxonomyType: 'tag',
      items: tags.map((t) => ({
        name: t.name,
        href: '/tag/' + t.slug,
        count: Number(t.count),
        color: t.color,
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/tag/:slug', async (req, res, next) => {
  try {
    const tag = await db('tags').where('slug', req.params.slug).first();
    if (!tag) return redirectOldSlug(req, res, next, 'tag', req.params.slug);

    const sort = req.query.sort || 'newest';
    const type = req.query.type || null;
    const qb = db('articles')
      .join('article_tags', 'articles.id', 'article_tags.article_id')
      .where('article_tags.tag_id', tag.id)
      .where('articles.status', 'published');

    const { articles, total, totalPages, currentPage } = await buildListing(qb, {
      page: req.query.page,
      sort,
      type,
    });

    res.render('listing/index', {
      title: '#' + tag.name,
      currentPath: '/tag/' + tag.slug,
      description:
        tag.description || 'Články označené tagom ' + tag.name + ' na ' + config.app.name + '.',
      ...seo.buildListingSeo(req, '/tag/' + tag.slug),
      jsonLd: seo.breadcrumbJsonLd(seo.getBaseUrl(req), [
        { name: 'Domov', path: '/' },
        { name: 'Tagy', path: '/tagy' },
        { name: '#' + tag.name },
      ]),
      listingTitle: '#' + tag.name,
      listingName: '#' + tag.name,
      listingTypeLabel: 'Tag',
      listingDescription: null,
      listingParentLabel: 'Tagy',
      listingParentHref: '/tagy',
      baseUrl: '/tag/' + tag.slug,
      articles,
      totalArticles: total,
      totalPages,
      currentPage,
      currentSort: sort,
      currentType: type,
      relatedTags: [],
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// ARTICLE DETAIL
// ---------------------------------------------------------------------------
router.get('/clanok/:slug', async (req, res, next) => {
  try {
    const slug = req.params.slug;
    const isPreview =
      req.query.preview === '1' && !!req.user && ['admin', 'editor'].includes(req.user.role);
    const banners = await bannerLoader.getBannersForPositions([
      'article_top',
      'article_sidebar',
      'article_bottom',
    ]);

    const article = await db('articles')
      .leftJoin('users', 'articles.author_id', 'users.id')
      .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
      .leftJoin('media as cover', 'articles.cover_media_id', 'cover.id')
      .leftJoin('media as og', 'articles.og_image_media_id', 'og.id')
      .where('articles.slug', slug)
      .where(function () {
        this.where('articles.status', 'published');
        // Redakcia vidí aj nepublikované články
        if (isPreview) {
          this.orWhereIn('articles.status', ['draft', 'review', 'scheduled', 'archived']);
        }
      })
      .select(
        'articles.*',
        'users.nickname as author_name',
        'author_media.thumbnail_path as author_avatar',
        'cover.thumbnail_path as cover_thumb',
        'cover.medium_path as cover_medium',
        'cover.original_path as cover_full',
        'og.original_path as og_path'
      )
      .first();

    if (!article) return redirectOldSlug(req, res, next, 'article', slug);

    const isPublished = article.status === 'published';
    if (isPublished) res.locals.visit = { articleId: article.id };
    else res.setHeader('Cache-Control', 'no-store');

    // Increment view count (fire-and-forget); náhľad konceptu sa nepočíta
    if (isPublished) db('articles')
      .where('id', article.id)
      .increment('view_count', 1)
      .catch(() => {});

    // Parse content
    let content = [];
    try {
      content =
        typeof article.content === 'string' ? JSON.parse(article.content) : article.content || [];
      if (!Array.isArray(content)) content = [];
    } catch {
      content = [];
    }

    // Load media for image/gallery blocks
    const mediaIds = [];
    for (const b of content) {
      if (b.type === 'image' && b.media_id) mediaIds.push(b.media_id);
      if (b.type === 'gallery' && Array.isArray(b.items)) {
        for (const it of b.items) {
          if (it.media_id) mediaIds.push(it.media_id);
        }
      }
      // section
      if (b.type === 'section' && b.media_id) mediaIds.push(b.media_id);
      // color_variants
      if (b.type === 'color_variants' && Array.isArray(b.variants)) {
        for (const v of b.variants) {
          if (v.media_id) mediaIds.push(v.media_id);
        }
      }
      // review_banner
      if (b.type === 'review_banner') {
        if (b.background_media_id) mediaIds.push(b.background_media_id);
        if (Array.isArray(b.slider_media_ids)) {
          for (const mid of b.slider_media_ids) {
            if (mid) mediaIds.push(mid);
          }
        }
      }
      // rvx galleries
      if (
        [
          'rvx_gallery_full',
          'rvx_gallery_exif',
          'rvx_gallery_modes',
          'rvx_gallery_samples',
          'rvx_gallery_hero',
        ].includes(b.type) &&
        Array.isArray(b.items)
      ) {
        for (const it of b.items) {
          if (it.media_id) mediaIds.push(it.media_id);
        }
      }
      if (b.type === 'rvx_accessories' && Array.isArray(b.items)) {
        for (const it of b.items) {
          if (it.media_id) mediaIds.push(it.media_id);
        }
      }
      if (b.type === 'rvx_gallery_compare' && Array.isArray(b.items)) {
        for (const it of b.items) {
          if (it.before_media_id) mediaIds.push(it.before_media_id);
          if (it.after_media_id) mediaIds.push(it.after_media_id);
        }
      }
    }

    let mediaMap = new Map();
    if (mediaIds.length > 0) {
      const rows = await db('media')
        .whereIn('id', [...new Set(mediaIds)])
        .select(
          'id',
          'thumbnail_path',
          'original_path',
          'medium_path',
          'width',
          'height',
          'mime',
          'caption',
          'alt_text'
        );
      mediaMap = new Map(rows.map((r) => [r.id, r]));
    }

    // Load banners for banner blocks
    const bannerBlockIds = content
      .filter((b) => b.type === 'banner' && b.banner_id)
      .map((b) => Number(b.banner_id));
    let bannerMap = new Map();
    if (bannerBlockIds.length > 0) {
      const bannerRows = await db('banners')
        .leftJoin('media', 'banners.image_media_id', 'media.id')
        .whereIn('banners.id', [...new Set(bannerBlockIds)])
        .select('banners.*', 'media.thumbnail_path', 'media.original_path');
      bannerMap = new Map(bannerRows.map((r) => [r.id, r]));
    }

    // Render blocks to HTML
    const contentHtml = blockRenderer.renderBlocks(await applyOffersToBlocks(content), {
      mediaMap,
      bannerMap,
    });
    const toc = blockRenderer.extractToc(content);

    // Primary category
    const catRow = await db('article_categories')
      .join('categories', 'article_categories.category_id', 'categories.id')
      .where('article_categories.article_id', article.id)
      .where('article_categories.is_primary', 1)
      .select('categories.id', 'categories.name', 'categories.slug')
      .first();

    // Tags
    const tags = await db('article_tags')
      .join('tags', 'article_tags.tag_id', 'tags.id')
      .where('article_tags.article_id', article.id)
      .select('tags.name', 'tags.slug', 'tags.color');

    const settings = await siteSettings.load();
    const relatedLimit = siteSettings.intSetting(settings, 'auto_related_count', 4, 12);

    // Súvisiace články: ručne vybrané a podľa stratégie článku doplnené automatikou
    const strategy = article.default_related_strategy || 'both';
    const relatedArticles = [];
    if (strategy !== 'auto') {
      relatedArticles.push(
        ...(await db('article_related')
      .join('articles as ra', 'article_related.related_article_id', 'ra.id')
      .leftJoin('media as rm', 'ra.cover_media_id', 'rm.id')
      .where('article_related.article_id', article.id)
      .where('ra.status', 'published')
      .select(
        'ra.id',
        'ra.title',
        'ra.slug',
        'ra.published_at',
        'ra.view_count',
        'rm.thumbnail_path as cover_thumb',
        'rm.medium_path as cover_medium',
        'ra.content as ra_content'
      )
      .orderBy('article_related.display_order', 'asc')
      .limit(relatedLimit))
      );
    }

    // Automatika podľa typu:
    // recenzia → iné recenzie; článok → články z rovnakej rubriky (fallback: kategória)
    if (strategy !== 'manual' && relatedArticles.length < relatedLimit) {
      const autoQ = db('articles as ra')
        .leftJoin('media as rm', 'ra.cover_media_id', 'rm.id')
        .where('ra.status', 'published')
        .whereNotIn('ra.id', [article.id, ...relatedArticles.map((r) => r.id)])
        .select(
          'ra.id',
          'ra.title',
          'ra.slug',
          'ra.published_at',
          'ra.view_count',
          'rm.thumbnail_path as cover_thumb',
          'rm.medium_path as cover_medium',
          'ra.content as ra_content'
        )
        .orderBy('ra.published_at', 'desc')
        .limit(relatedLimit - relatedArticles.length);

      if (article.type === 'review') {
        autoQ.where('ra.type', 'review');
      } else {
        const rubRow = await db('article_rubrics').where('article_id', article.id).first();
        if (rubRow) {
          autoQ
            .join('article_rubrics as arr', 'ra.id', 'arr.article_id')
            .where('arr.rubric_id', rubRow.rubric_id)
            .where('ra.type', '!=', 'review');
        } else if (catRow) {
          autoQ
            .join('article_categories as acx', 'ra.id', 'acx.article_id')
            .where('acx.category_id', catRow.id);
        }
      }
      relatedArticles.push(...(await autoQ));
    }

    // Extract review scores for related articles
    relatedArticles.forEach((r) => {
      r.reviewScore = null;
      if (r.ra_content) {
        try {
          var blocks = typeof r.ra_content === 'string' ? JSON.parse(r.ra_content) : r.ra_content;
          if (Array.isArray(blocks)) {
            var ratingBlock = blocks.find((b) => b.type === 'rating' && b.total_score);
            if (ratingBlock) r.reviewScore = Number(ratingBlock.total_score);
          }
        } catch (e) {}
      }
      delete r.ra_content; // don't send full content to template
    });
    // Read time estimate from content
    let wordCount = 0;
    for (const b of content) {
      if (b.text) wordCount += b.text.split(/\s+/).length;
      if (b.type === 'list' && Array.isArray(b.items)) {
        for (const it of b.items) wordCount += String(it).split(/\s+/).length;
      }
    }
    const readTime = (article.read_time_min || Math.max(1, Math.round(wordCount / 200))) + ' min';
    const viewsFormatted =
      article.view_count >= 1000
        ? (article.view_count / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
        : String(article.view_count || 0);

    // OG image URL
    let ogImage = null;
    if (article.og_path) ogImage = '/uploads/' + article.og_path;
    else if (article.cover_full) ogImage = '/uploads/' + article.cover_full;

    // Review data — extracted from article content blocks
    const reviewData = {
      score: null,
      badge: '',
      verdict_title: '',
      verdict_text: '',
      breakdown: [],
      specs: [],
      pros: [],
      cons: [],
    };
    if (article.type === 'review' && Array.isArray(content)) {
      for (const b of content) {
        if (b.type === 'rating') {
          reviewData.score = b.total_score || null;
          reviewData.badge = b.badge || '';
          reviewData.verdict_title = b.verdict_title || '';
          reviewData.verdict_text = b.verdict_text || '';
        }
        if (b.type === 'rating_breakdown' && Array.isArray(b.criteria)) {
          reviewData.breakdown = b.criteria.map((c) => ({ label: c.name, val: c.score }));
        }
        if (b.type === 'specs' && Array.isArray(b.rows)) {
          reviewData.specs = b.rows.map((r) => ({ label: r.key, value: r.value }));
        }
        if (b.type === 'pros_cons') {
          if (Array.isArray(b.pros) && b.pros.length) reviewData.pros = b.pros;
          if (Array.isArray(b.cons) && b.cons.length) reviewData.cons = b.cons;
        }
      }
    }

    const viewTemplate = article.type === 'review' ? 'article/review' : 'article/show';

    // JSON-LD
    const baseUrl = seo.getBaseUrl(req);
    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: article.title,
      description: article.excerpt || '',
      author: { '@type': 'Person', name: article.author_name || 'Redakcia' },
      datePublished: article.published_at
        ? new Date(article.published_at).toISOString()
        : undefined,
      dateModified: new Date(article.updated_at).toISOString(),
      publisher: {
        '@type': 'Organization',
        name: siteSettings.siteName(settings),
        logo: { '@type': 'ImageObject', url: baseUrl + '/img/favicon.svg' },
      },
      url: baseUrl + '/clanok/' + article.slug,
      mainEntityOfPage: { '@type': 'WebPage', '@id': baseUrl + '/clanok/' + article.slug },
    };
    if (ogImage) jsonLd.image = ogImage.startsWith('http') ? ogImage : baseUrl + ogImage;

    // Product JSON-LD pre recenzie — Google vyžaduje, aby Product mal
    // aspoň jedno z offers/review/aggregateRating, preto štruktúra
    // Product -> review (nie Review -> itemReviewed).
    let productLd = null;
    if (article.type === 'review' && reviewData.score) {
      const productName = article.title
        .replace(/^\s*recenzia\s*[:\-–—]?\s*/i, '')
        .replace(/[–—·|].*/, '')
        .trim();
      const reviewLd = {
        '@type': 'Review',
        author: { '@type': 'Person', name: article.author_name || 'Redakcia' },
        datePublished: article.published_at
          ? new Date(article.published_at).toISOString()
          : undefined,
        reviewRating: {
          '@type': 'Rating',
          ratingValue: reviewData.score,
          bestRating: 10,
          worstRating: 0,
        },
      };
      if (reviewData.verdict_text) reviewLd.reviewBody = reviewData.verdict_text;
      if (reviewData.pros.length) {
        reviewLd.positiveNotes = {
          '@type': 'ItemList',
          itemListElement: reviewData.pros.map((txt, i) => ({
            '@type': 'ListItem',
            position: i + 1,
            name: txt,
          })),
        };
      }
      if (reviewData.cons.length) {
        reviewLd.negativeNotes = {
          '@type': 'ItemList',
          itemListElement: reviewData.cons.map((txt, i) => ({
            '@type': 'ListItem',
            position: i + 1,
            name: txt,
          })),
        };
      }
      productLd = {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: productName,
        review: reviewLd,
      };
      if (jsonLd.image) productLd.image = jsonLd.image;
    }
    const canonicalUrl = baseUrl + '/clanok/' + article.slug;

    // BreadcrumbList
    const breadcrumbLd = seo.breadcrumbJsonLd(baseUrl, [
      { name: 'Domov', path: '/' },
      ...(catRow ? [{ name: catRow.name, path: '/kategorie/' + catRow.slug }] : []),
      { name: article.title },
    ]);

    // Make ogImage absolute
    const ogImageAbs = ogImage ? (ogImage.startsWith('http') ? ogImage : baseUrl + ogImage) : null;

    res.render(viewTemplate, {
      title: article.seo_title || article.title,
      description: article.seo_description || article.excerpt || '',
      currentPath: '/clanok/' + article.slug,
      article,
      contentHtml,
      toc,
      coverImage: article.cover_full || null,
      ogImage: ogImageAbs,
      category: catRow || null,
      tags,
      relatedArticles,
      readTime,
      viewsFormatted,
      reviewData,
      jsonLd: productLd ? [jsonLd, breadcrumbLd, productLd] : [jsonLd, breadcrumbLd],
      canonicalUrl,
      metaRobots: isPublished ? null : 'noindex, nofollow',
      ogType: 'article',
      ogTitle: article.seo_title || article.title,
      ogDescription: article.seo_description || article.excerpt || '',
      articleMeta: {
        publishedTime: article.published_at ? new Date(article.published_at).toISOString() : null,
        modifiedTime: new Date(article.updated_at).toISOString(),
        section: catRow ? catRow.name : null,
        tags: tags.map((t) => t.name),
      },
      banners,
    });
  } catch (err) {
    log.error('article detail failed', { err: err.message });
    next(err);
  }
});

// ---------------------------------------------------------------------------
// HOMEPAGE
// ---------------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const homeData = await cache.getOrSet('homepage', 60, async () => {
      // 1. Featured články pre slider (posledné 4 featured + published)
      const featured = await db('articles')
        .leftJoin('users', 'articles.author_id', 'users.id')
        .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
        .leftJoin('media', 'articles.cover_media_id', 'media.id')
        .where('articles.status', 'published')
        .where('articles.is_featured', 1)
        .select(
          'articles.id',
          'articles.title',
          'articles.slug',
          'articles.excerpt',
          'articles.type',
          'articles.published_at',
          'articles.view_count',
          'articles.read_time_min',
          'users.nickname as author_name',
          'author_media.thumbnail_path as author_avatar',
          'media.thumbnail_path as cover_thumb',
          'media.medium_path as cover_medium',
          'media.original_path as cover_full'
        )
        .orderBy('articles.published_at', 'desc')
        .limit(4);

      // 2. Najnovšie články (pre Novinky sekciu — bento)
      const latest = await db('articles')
        .leftJoin('users', 'articles.author_id', 'users.id')
        .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
        .leftJoin('media', 'articles.cover_media_id', 'media.id')
        .where('articles.status', 'published')
        .select(
          'articles.id',
          'articles.title',
          'articles.slug',
          'articles.excerpt',
          'articles.type',
          'articles.published_at',
          'articles.view_count',
          'articles.read_time_min',
          'users.nickname as author_name',
          'author_media.thumbnail_path as author_avatar',
          'media.thumbnail_path as cover_thumb',
          'media.medium_path as cover_medium',
          'media.original_path as cover_full'
        )
        .orderBy('articles.published_at', 'desc')
        .limit(8);

      // 3. Trending — TOP 6 najčítanejších za posledný týždeň
      const oneWeekAgo = new Date(Date.now() - 7 * 86_400_000);
      const trending = await db('articles')
        .leftJoin('users', 'articles.author_id', 'users.id')
        .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
        .leftJoin('media', 'articles.cover_media_id', 'media.id')
        .where('articles.status', 'published')
        .where('articles.published_at', '>=', oneWeekAgo)
        .select(
          'articles.id',
          'articles.title',
          'articles.slug',
          'articles.excerpt',
          'articles.type',
          'articles.published_at',
          'articles.view_count',
          'articles.read_time_min',
          'users.nickname as author_name',
          'author_media.thumbnail_path as author_avatar',
          'media.thumbnail_path as cover_thumb',
          'media.medium_path as cover_medium'
        )
        .orderBy('articles.view_count', 'desc')
        .limit(6);

      // Ak nie je dosť trending článkov za týždeň, dopln celkovo najčítanejšie
      if (trending.length < 6) {
        const excludeIds = trending.map((a) => a.id);
        const extra = await db('articles')
          .leftJoin('users', 'articles.author_id', 'users.id')
          .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
          .leftJoin('media', 'articles.cover_media_id', 'media.id')
          .where('articles.status', 'published')
          .whereNotIn('articles.id', excludeIds)
          .select(
            'articles.id',
            'articles.title',
            'articles.slug',
            'articles.excerpt',
            'articles.type',
            'articles.published_at',
            'articles.view_count',
            'articles.read_time_min',
            'users.nickname as author_name',
            'author_media.thumbnail_path as author_avatar',
            'media.thumbnail_path as cover_thumb',
            'media.medium_path as cover_medium'
          )
          .orderBy('articles.view_count', 'desc')
          .limit(6 - trending.length);
        trending.push(...extra);
      }

      // 4. Editor's Pick — manuálne zvolený článok (nastavenie editors_pick_article_id),
      // fallback: najčítanejší published článok
      const pickQuery = () =>
        db('articles')
          .leftJoin('users', 'articles.author_id', 'users.id')
          .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
          .leftJoin('media', 'articles.cover_media_id', 'media.id')
          .where('articles.status', 'published')
          .select(
            'articles.id',
            'articles.title',
            'articles.slug',
            'articles.excerpt',
            'articles.type',
            'articles.published_at',
            'articles.view_count',
            'articles.read_time_min',
            'users.nickname as author_name',
            'author_media.thumbnail_path as author_avatar',
            'media.thumbnail_path as cover_thumb',
            'media.medium_path as cover_medium',
            'media.original_path as cover_full'
          );

      let editorsPick = null;
      const pickSetting = await db('settings').where('key', 'editors_pick_article_id').first();
      const pickId = pickSetting ? Number(pickSetting.value) : 0;
      if (pickId) {
        editorsPick = await pickQuery().where('articles.id', pickId).first();
      }
      if (!editorsPick) {
        editorsPick = await pickQuery().orderBy('articles.view_count', 'desc').first();
      }

      // 5. Reviews — posledné published recenzie
      const reviews = await db('articles')
        .leftJoin('users', 'articles.author_id', 'users.id')
        .leftJoin('media as author_media', 'users.avatar_media_id', 'author_media.id')
        .leftJoin('media', 'articles.cover_media_id', 'media.id')
        .where('articles.status', 'published')
        .where('articles.type', 'review')
        .select(
          'articles.id',
          'articles.title',
          'articles.slug',
          'articles.excerpt',
          'articles.type',
          'articles.published_at',
          'articles.view_count',
          'articles.read_time_min',
          'users.nickname as author_name',
          'author_media.thumbnail_path as author_avatar',
          'media.thumbnail_path as cover_thumb',
          'media.medium_path as cover_medium',
          'media.original_path as cover_full'
        )
        .orderBy('articles.published_at', 'desc')
        .limit(6);

      // Načítaj skóre pre všetky recenzie (reviews sekcia + featured slider)
      const reviewIds = [
        ...new Set([
          ...reviews.map((r) => r.id),
          ...featured.filter((a) => a.type === 'review').map((a) => a.id),
        ]),
      ];
      let reviewScoreMap = new Map();
      if (reviewIds.length > 0) {
        const scoreRows = await db('ranking_items as ri')
          .leftJoin('ranking_item_values as riv', 'riv.ranking_item_id', 'ri.id')
          .leftJoin('ranking_criteria as rc', 'rc.id', 'riv.criterion_id')
          .whereIn('ri.article_id', reviewIds)
          .groupBy('ri.id', 'ri.article_id', 'ri.override_score')
          .select(
            'ri.article_id',
            'ri.override_score',
            db.raw(
              "AVG(CASE WHEN rc.field_type != 'price' THEN riv.value_decimal END) as avg_score"
            )
          );
        for (const row of scoreRows) {
          const score =
            row.override_score !== null && row.override_score !== undefined
              ? Number(row.override_score)
              : row.avg_score !== null
                ? Math.round(Number(row.avg_score) * 10) / 10
                : null;
          if (score !== null && !reviewScoreMap.has(row.article_id)) {
            reviewScoreMap.set(Number(row.article_id), score);
          }
        }
      }

      // 4. Tagy pre článok (pre bento overlay tag)
      const articleIds = [...new Set([...featured, ...latest, ...trending].map((a) => a.id))];
      let tagMap = new Map();
      if (articleIds.length > 0) {
        const tagRows = await db('article_tags')
          .join('tags', 'article_tags.tag_id', 'tags.id')
          .whereIn('article_tags.article_id', articleIds)
          .select('article_tags.article_id', 'tags.name', 'tags.slug', 'tags.color');
        for (const r of tagRows) {
          if (!tagMap.has(r.article_id)) tagMap.set(r.article_id, []);
          tagMap.get(r.article_id).push(r);
        }
      }

      // 5. Primárna kategória pre článok
      let catMap = new Map();
      if (articleIds.length > 0) {
        const catRows = await db('article_categories')
          .join('categories', 'article_categories.category_id', 'categories.id')
          .whereIn('article_categories.article_id', articleIds)
          .where('article_categories.is_primary', 1)
          .select('article_categories.article_id', 'categories.name', 'categories.slug');
        for (const r of catRows) {
          catMap.set(r.article_id, r);
        }
      }

      // 6. Rubriky pre článok
      let rubMap = new Map();
      if (articleIds.length > 0) {
        const rubRows = await db('article_rubrics')
          .join('rubrics', 'article_rubrics.rubric_id', 'rubrics.id')
          .whereIn('article_rubrics.article_id', articleIds)
          .select('article_rubrics.article_id', 'rubrics.name', 'rubrics.slug');
        for (const r of rubRows) {
          if (!rubMap.has(r.article_id)) rubMap.set(r.article_id, []);
          rubMap.get(r.article_id).push(r);
        }
      }

      // Helper: obohat článok o relačné dáta
      function enrich(a) {
        return {
          ...a,
          tags: tagMap.get(a.id) || [],
          category: catMap.get(a.id) || null,
          rubrics: rubMap.get(a.id) || [],
          readTime: (a.read_time_min || 3) + ' min',
          viewsFormatted: formatViews(a.view_count),
          score: reviewScoreMap.get(Number(a.id)) ?? null,
        };
      }

      function formatViews(count) {
        if (!count || count === 0) return '0';
        if (count >= 1000) return (count / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
        return String(count);
      }

      return {
        featured: featured.map(enrich),
        latest: latest.map(enrich),
        trending: trending.map(enrich),
        editorsPick: editorsPick ? enrich(editorsPick) : null,
        reviews: reviews.map(enrich),
      };
    }); // end cache

    const banners = await bannerLoader.getBannersForPositions([
      'home_after_hero',
      'home_after_news',
      'home_after_trending',
      'home_after_reviews',
      'home_after_editors_pick',
      'home_after_textfeed',
      'home_after_compact',
    ]);

    const homeBaseUrl = seo.getBaseUrl(req);
    const settings = await siteSettings.load();
    const siteTitle = siteSettings.siteName(settings);
    const socialProfiles = Object.keys(settings)
      .filter((k) => k.startsWith('social_') && /^https?:\/\//.test(settings[k]))
      .map((k) => settings[k]);
    const brandAlternates = ['KukniTech', 'Kukni Tech', 'kukni.tech', 'kuknitech'];
    res.render('home/index', {
      title: 'Recenzie, novinky a rebríčky zo sveta technológií',
      currentPath: req.path,
      ...homeData,
      description: settings.site_description || DEFAULT_DESCRIPTION,
      canonicalUrl: homeBaseUrl + '/',
      jsonLd: [
        {
          '@context': 'https://schema.org',
          '@type': 'WebSite',
          name: siteTitle,
          alternateName: brandAlternates,
          url: homeBaseUrl + '/',
          potentialAction: {
            '@type': 'SearchAction',
            target: {
              '@type': 'EntryPoint',
              urlTemplate: homeBaseUrl + '/hladaj?q={search_term_string}',
            },
            'query-input': 'required name=search_term_string',
          },
        },
        {
          '@context': 'https://schema.org',
          '@type': 'Organization',
          name: siteTitle,
          alternateName: brandAlternates,
          url: homeBaseUrl + '/',
          logo: homeBaseUrl + '/img/favicon.svg',
          ...(socialProfiles.length && { sameAs: socialProfiles }),
        },
      ],
      banners: banners,
    });
  } catch (err) {
    log.error('homepage query failed', { err: err.message });
    next(err);
  }
});

router.get('/dev', (req, res, next) => {
  if (!config.app.isDev) return next();
  return res.render('_dev/welcome', {
    title: config.app.name + ' — Debug',
    appName: config.app.name,
    env: config.app.env,
    nodeVersion: process.version,
    serverTime: new Date().toISOString(),
  });
});

/** Text do XML: escapuje značky a zahodí znaky, ktoré XML nepovoľuje. */
function xmlEscape(value) {
  return (
    String(value ?? '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]
      )
  );
}

// ---------------------------------------------------------------------------
// RSS FEED
// ---------------------------------------------------------------------------
router.get('/rss', async (req, res, next) => {
  try {
    const baseUrl = seo.getBaseUrl(req);
    const articles = await db('articles')
      .leftJoin('users', 'articles.author_id', 'users.id')
      .where('articles.status', 'published')
      .select(
        'articles.title',
        'articles.slug',
        'articles.excerpt',
        'articles.published_at',
        'users.nickname as author_name'
      )
      .orderBy('articles.published_at', 'desc')
      .limit(20);

    const siteTitle = siteSettings.siteName(await siteSettings.load());
    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml +=
      '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"' +
      ' xmlns:dc="http://purl.org/dc/elements/1.1/">\n<channel>\n';
    xml += `  <title>${xmlEscape(siteTitle)}</title>\n`;
    xml += `  <link>${xmlEscape(baseUrl)}</link>\n`;
    xml += '  <description>Nezávislý tech magazín</description>\n';
    xml += '  <language>sk</language>\n';
    xml += `  <atom:link href="${xmlEscape(baseUrl)}/rss" rel="self" type="application/rss+xml"/>\n`;

    for (const a of articles) {
      const link = xmlEscape(baseUrl + '/clanok/' + a.slug);
      xml += '  <item>\n';
      xml += `    <title>${xmlEscape(a.title)}</title>\n`;
      xml += `    <link>${link}</link>\n`;
      xml += `    <guid>${link}</guid>\n`;
      if (a.excerpt) xml += `    <description>${xmlEscape(a.excerpt)}</description>\n`;
      if (a.author_name) xml += `    <dc:creator>${xmlEscape(a.author_name)}</dc:creator>\n`;
      if (a.published_at) {
        xml += `    <pubDate>${new Date(a.published_at).toUTCString()}</pubDate>\n`;
      }
      xml += '  </item>\n';
    }

    xml += '</channel>\n</rss>';
    res.type('application/rss+xml').send(xml);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// ROBOTS.TXT
// ---------------------------------------------------------------------------
router.get('/robots.txt', (req, res) => {
  const baseUrl = seo.getBaseUrl(req);
  res
    .type('text/plain')
    .send(
      `User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /api/\nDisallow: /profil/\n\nSitemap: ${baseUrl}/sitemap.xml`
    );
});

// ---------------------------------------------------------------------------
// SITEMAP.XML
// ---------------------------------------------------------------------------
router.get('/sitemap.xml', async (req, res, next) => {
  try {
    const baseUrl = seo.getBaseUrl(req);
    const urls = [];

    // Homepage
    urls.push({ loc: baseUrl + '/', priority: '1.0', changefreq: 'daily' });

    // Published articles
    const articles = await db('articles')
      .where('status', 'published')
      .select('slug', 'type', 'updated_at')
      .orderBy('published_at', 'desc');
    for (const a of articles) {
      urls.push({
        loc: baseUrl + '/clanok/' + a.slug,
        lastmod: new Date(a.updated_at).toISOString().slice(0, 10),
        priority: a.type === 'review' ? '0.9' : '0.8',
        changefreq: 'monthly',
      });
    }

    // Rankings
    const rankings = await db('rankings').where('status', 'active').select('slug', 'updated_at');
    for (const r of rankings) {
      urls.push({
        loc: baseUrl + '/rebricky/' + r.slug,
        lastmod: new Date(r.updated_at).toISOString().slice(0, 10),
        priority: '0.7',
        changefreq: 'weekly',
      });
    }

    // Categories
    const cats = await db('categories').select('slug');
    for (const c of cats) {
      urls.push({ loc: baseUrl + '/kategorie/' + c.slug, priority: '0.6', changefreq: 'weekly' });
    }

    // Taxonomy index pages
    urls.push({ loc: baseUrl + '/kategorie', priority: '0.5', changefreq: 'weekly' });
    urls.push({ loc: baseUrl + '/tagy', priority: '0.4', changefreq: 'weekly' });
    urls.push({ loc: baseUrl + '/rubriky', priority: '0.4', changefreq: 'weekly' });
    urls.push({ loc: baseUrl + '/rebricky', priority: '0.7', changefreq: 'weekly' });

    // Tags
    const tagRows = await db('tags').select('slug');
    for (const t of tagRows) {
      urls.push({ loc: baseUrl + '/tag/' + t.slug, priority: '0.4', changefreq: 'weekly' });
    }

    // Rubrics
    const rubricRows = await db('rubrics').select('slug');
    for (const rb of rubricRows) {
      urls.push({ loc: baseUrl + '/rubrika/' + rb.slug, priority: '0.5', changefreq: 'weekly' });
    }

    // Static pages
    const pages = await db('pages').where('status', 'published').select('slug', 'updated_at');
    for (const p of pages) {
      urls.push({
        loc: baseUrl + '/' + p.slug,
        lastmod: new Date(p.updated_at).toISOString().slice(0, 10),
        priority: '0.5',
        changefreq: 'monthly',
      });
    }

    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
    for (const u of urls) {
      xml += '  <url>\n';
      xml += '    <loc>' + xmlEscape(u.loc) + '</loc>\n';
      if (u.lastmod) xml += '    <lastmod>' + u.lastmod + '</lastmod>\n';
      if (u.changefreq) xml += '    <changefreq>' + u.changefreq + '</changefreq>\n';
      if (u.priority) xml += '    <priority>' + u.priority + '</priority>\n';
      xml += '  </url>\n';
    }
    xml += '</urlset>';

    res.type('application/xml').send(xml);
  } catch (err) {
    next(err);
  }
});

// Rate limit pre kontaktný formulár — re-renderuje stránku s chybou (nie JSON)
const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hodina
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req, res, next) => {
    return renderStaticPage(req, res.status(429), next, 'kontakt', {
      flashError: 'Príliš veľa odoslaní. Skús to znova o hodinu.',
    });
  },
});

// ---------------------------------------------------------------------------
// CONTACT FORM — POST /kontakt
// ---------------------------------------------------------------------------
router.post('/kontakt', contactLimiter, async (req, res, next) => {
  try {
    const name = String(req.body.name || '')
      .trim()
      .slice(0, 120);
    const email = String(req.body.email || '')
      .trim()
      .slice(0, 255);
    const subject =
      String(req.body.subject || '')
        .trim()
        .slice(0, 255) || null;
    const message = String(req.body.message || '')
      .trim()
      .slice(0, 5000);

    if (!name || !email || !message) {
      return renderStaticPage(req, res, next, 'kontakt', {
        flashError: 'Vyplň všetky povinné polia (meno, email, správa).',
      });
    }

    if (!(await turnstile.verify(req))) {
      return renderStaticPage(req, res, next, 'kontakt', { flashError: turnstile.ERROR_MESSAGE });
    }

    // Basic email validation
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return renderStaticPage(req, res, next, 'kontakt', {
        flashError: 'Zadaj platnú emailovú adresu.',
      });
    }

    await db('contact_messages').insert({
      name,
      email,
      subject,
      message,
      ip_hash: hashRequestIp(req),
    });

    // Do súkromných správ len pre prihláseného. E-mail vo formulári si môže
    // ktokoľvek vymyslieť, preto podľa neho účet nikdy nehľadáme.
    const registeredUser = req.user;

    if (registeredUser && registeredUser.role !== 'admin') {
      // Nájdi admin usera (prvý admin v systéme)
      const admin = await db('users').where('role', 'admin').first();

      if (admin) {
        // Nájdi alebo vytvor contact konverzáciu
        let contactConv = await db('conversation_participants as cp1')
          .join('conversation_participants as cp2', 'cp1.conversation_id', 'cp2.conversation_id')
          .join('conversations as c', 'cp1.conversation_id', 'c.id')
          .where('cp1.user_id', admin.id)
          .where('cp2.user_id', registeredUser.id)
          .where('c.type', 'contact')
          .select('c.id')
          .first();

        let convId;
        if (contactConv) {
          convId = contactConv.id;
        } else {
          const [newId] = await db('conversations').insert({
            type: 'contact',
            last_message_at: new Date(),
          });
          convId = newId;
          await db('conversation_participants').insert([
            { conversation_id: convId, user_id: admin.id },
            { conversation_id: convId, user_id: registeredUser.id },
          ]);
        }

        // Vlož kontaktnú správu do konverzácie
        const msgContent = (subject ? '[' + subject + '] ' : '') + message;
        await db('messages').insert({
          conversation_id: convId,
          sender_id: registeredUser.id,
          content: msgContent,
          is_system: false,
        });

        await db('conversations').where('id', convId).update({ last_message_at: new Date() });
      }
    }

    log.info('contact form submitted', { userId: req.user?.id || null });

    return renderStaticPage(req, res, next, 'kontakt', {
      flashSuccess: 'Ďakujeme! Tvoja správa bola odoslaná. Ozveme sa čo najskôr.',
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// BOOKMARKS — GET /ulozene
// ---------------------------------------------------------------------------
router.get('/ulozene', async (req, res, next) => {
  try {
    let bookmarks = [];
    if (req.user) {
      bookmarks = await db('user_bookmarks')
        .join('articles', 'user_bookmarks.article_id', 'articles.id')
        .leftJoin('users', 'articles.author_id', 'users.id')
        .leftJoin('media', 'articles.cover_media_id', 'media.id')
        .where('user_bookmarks.user_id', req.user.id)
        .where('articles.status', 'published')
        .select(
          'articles.id',
          'articles.title',
          'articles.slug',
          'articles.excerpt',
          'articles.type',
          'articles.published_at',
          'articles.view_count',
          'articles.read_time_min',
          'users.nickname as author_name',
          'media.thumbnail_path as cover_thumb',
          'media.medium_path as cover_medium',
          'user_bookmarks.created_at as saved_at'
        )
        .orderBy('user_bookmarks.created_at', 'desc');
    }
    res.render('bookmarks/index', {
      title: 'Uložené články',
      currentPath: '/ulozene',
      bookmarks,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// STATIC PAGES — GET /:slug (MUSÍ byť posledná route!)
// ---------------------------------------------------------------------------
router.get('/:slug', async (req, res, next) => {
  try {
    await renderStaticPage(req, res, next, req.params.slug);
  } catch (err) {
    next(err);
  }
});

// Helper funkcia
async function renderStaticPage(req, res, next, slug, extras = {}) {
  const pg = await db('pages').where('slug', slug).where('status', 'published').first();
  const banners = await bannerLoader.getBannersForPositions(['page_top']);

  if (!pg) return redirectOldSlug(req, res, next, 'page', slug);
  res.locals.visit = { pageId: pg.id };

  let content = [];
  try {
    content = typeof pg.content === 'string' ? JSON.parse(pg.content) : pg.content || [];
    if (!Array.isArray(content)) content = [];
  } catch {
    content = [];
  }

  // Extract sp_legal_meta from first block (for hero rendering)
  let legalMeta = null;
  let renderContent = content;
  if (content.length > 0 && content[0].type === 'sp_legal_meta') {
    legalMeta = content[0];
    renderContent = content.slice(1);
  }

  // Load media IDs used in image blocks
  const mediaIds = renderContent
    .filter((b) => b.type === 'image' && b.media_id)
    .map((b) => b.media_id);
  let mediaMap = new Map();
  if (mediaIds.length > 0) {
    const rows = await db('media').whereIn('id', mediaIds);
    mediaMap = new Map(rows.map((r) => [r.id, r]));
  }

  // CSRF token for contact form
  let csrfToken = null;
  if (renderContent.some((b) => b.type === 'sp_contact_form')) {
    const { generateToken } = require('../middleware/csrf');
    csrfToken = generateToken(req, res);
  }

  const { html: contentHtml, sections } = pageRenderer.renderPageBlocks(renderContent, {
    mediaMap,
    turnstileSiteKey: turnstile.isEnabled() ? config.turnstile.siteKey : null,
  });

  // Inject CSRF token into contact form
  let finalHtml = contentHtml;
  if (csrfToken) {
    finalHtml = contentHtml.replace(
      'name="_csrf" value=""',
      'name="_csrf" value="' + csrfToken + '"'
    );
  }

  res.render('page/show', {
    title: pg.seo_title || pg.title,
    currentPath: '/' + pg.slug,
    pg,
    legalMeta,
    contentHtml: finalHtml,
    sections,
    baseUrl: seo.getBaseUrl(req),
    flashSuccess: extras.flashSuccess || null,
    flashError: extras.flashError || null,
    csrfToken,
    canonicalUrl: seo.getBaseUrl(req) + '/' + pg.slug,
    ogType: 'website',
    banners,
  });
}

router.use((req, res) => {
  res.status(404).render('errors/404', {
    title: 'Stránka nenájdená',
    currentPath: '',
  });
});

module.exports = router;

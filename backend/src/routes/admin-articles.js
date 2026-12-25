/**
 * Admin articles routes  (Phase 5.6 — final)
 *
 * Pridané:
 *   - GET /search — JSON search articles (pre related picker)
 *   - default_related_strategy v save
 *   - article_related sync
 *   - loadRelatedArticles helper
 */

'use strict';

const express = require('express');

const db = require('../db');
const log = require('../logger');
const { requireAuth, requireRole } = require('../middleware/auth');
const { generateToken } = require('../middleware/csrf');
const articles = require('../utils/articles');
const blocks = require('../utils/blocks');
const revisions = require('../utils/revisions');
const mediaUsages = require('../utils/media-usages');
const {
  loadArticleRankings,
  saveArticleRankings,
  previewArticleRankings,
} = require('../utils/article-rankings');
const { recordSlugChange } = require('../utils/slug-redirects');
const aiAssistant = require('../integrations/ai-assistant');
const cache = require('../utils/cache');
const multer = require('multer');
const fs = require('fs/promises');
const path = require('path');
const config = require('../../../config');
const media = require('../utils/media');
const { validateRequest } = require('../middleware/csrf');

const router = express.Router();
router.use(requireAuth());
router.use(requireRole('admin', 'editor'));

// Multer pre upload priamo z media pickera (JSON odpoveď)
const PICKER_TEMP_DIR = path.join(config.paths.uploads, 'temp');
fs.mkdir(PICKER_TEMP_DIR, { recursive: true }).catch(() => {});
const pickerUpload = multer({
  dest: PICKER_TEMP_DIR,
  limits: {
    fileSize: config.uploads.image.maxSizeBytes,
    files: 20,
  },
  fileFilter: (req, file, cb) => {
    if (config.uploads.image.allowedMimes.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Nepodporovaný typ: ' + file.originalname));
  },
});

// ---------------------------------------------------------------------------
// API endpoints
// ---------------------------------------------------------------------------

router.get('/media-thumb/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'invalid id' });
    const m = await db('media')
      .where('id', id)
      .select('id', 'thumbnail_path', 'original_filename', 'alt_text')
      .first();
    if (!m) return res.status(404).json({ error: 'not found' });
    res.json(m);
  } catch (err) {
    next(err);
  }
});

// POST /media-upload — upload z pickera, vracia JSON s nahranými obrázkami
router.post('/media-upload', (req, res) => {
  pickerUpload.array('files', 20)(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: media.uploadErrorMessage(err) });
    }
    if (!validateRequest(req)) {
      if (req.files) for (const f of req.files) await fs.unlink(f.path).catch(() => {});
      return res.status(403).json({ error: 'Neplatný CSRF token.' });
    }
    const files = req.files || [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Žiadny súbor.' });
    }
    const uploaded = [];
    const errors = [];
    for (const file of files) {
      try {
        const result = await media.processImageUpload({
          file,
          uploaderId: req.user.id,
          altText: null,
          caption: null,
        });
        uploaded.push({ id: result.id, thumbnail_path: result.thumbnailPath });
      } catch (e) {
        await fs.unlink(file.path).catch(() => {});
        errors.push(`${file.originalname}: ${e.message}`);
      }
    }
    log.info('picker upload', { count: uploaded.length, userId: req.user.id });
    return res.json({ uploaded, errors });
  });
});

router.get('/media-picker', async (req, res, next) => {
  try {
    // Fetch specific items by IDs (for preview loading)
    if (req.query.ids) {
      const ids = String(req.query.ids)
        .split(',')
        .map(Number)
        .filter((n) => n > 0);
      if (ids.length === 0) return res.json({ items: [] });
      const items = await db('media')
        .select('id', 'thumbnail_path', 'original_filename', 'alt_text', 'type', 'width', 'height')
        .whereIn('id', ids);
      return res.json({
        items,
        total: items.length,
        page: 1,
        per_page: items.length,
        total_pages: 1,
      });
    }

    const PER_PAGE = 24;
    const q = String(req.query.q || '').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const offset = (page - 1) * PER_PAGE;
    const type = req.query.type === 'all' ? null : 'image';

    const buildWhere = (qb) => {
      if (type) qb.where('type', type);
      if (q) {
        qb.where(function () {
          this.where('original_filename', 'like', `%${q}%`)
            .orWhere('alt_text', 'like', `%${q}%`)
            .orWhere('caption', 'like', `%${q}%`);
        });
      }
      return qb;
    };

    const totalRow = await buildWhere(db('media')).count({ c: '*' }).first();
    const total = Number(totalRow.c);
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    const items = await buildWhere(
      db('media')
        .select('id', 'thumbnail_path', 'original_filename', 'alt_text', 'type', 'width', 'height')
        .orderBy('id', 'desc')
        .limit(PER_PAGE)
        .offset(offset)
    );

    res.json({
      items,
      total,
      page,
      per_page: PER_PAGE,
      total_pages: totalPages,
      query: { q, type },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Article search — pre related articles picker.
 *
 * Query: q (text), exclude (article_id ktorý vylúčiť — vlastné ID)
 * Vráti max 20 publikovaných alebo draft článkov, podľa title LIKE.
 */
router.get('/search', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const exclude = Number(req.query.exclude) || 0;
    if (!q || q.length < 2) {
      return res.json({ items: [] });
    }

    const rows = await db('articles')
      .whereNot('status', 'trash')
      .where('id', '!=', exclude)
      .where('title', 'like', `%${q}%`)
      .select('id', 'title', 'slug', 'status', 'type')
      .orderBy('updated_at', 'desc')
      .limit(20);

    res.json({ items: rows });
  } catch (err) {
    next(err);
  }
});

const PER_PAGE = 20;
const STATUS_TABS = [
  { key: 'all', label: 'Všetko', filter: { excludeTrash: true } },
  { key: 'draft', label: 'Drafty', filter: { status: 'draft' } },
  { key: 'scheduled', label: 'Naplánované', filter: { status: 'scheduled' } },
  { key: 'published', label: 'Publikované', filter: { status: 'published' } },
  { key: 'archived', label: 'Archív', filter: { status: 'archived' } },
  { key: 'trash', label: 'Kôš', filter: { status: 'trash' } },
];

function buildFlash(req) {
  return {
    created: !!req.query.created,
    updated: !!req.query.updated,
    trashed: !!req.query.trashed,
    restored: !!req.query.restored,
    deleted: !!req.query.deleted,
    err: req.query.err ? String(req.query.err) : null,
  };
}

async function loadMediaMap(ids) {
  if (!ids || ids.length === 0) return new Map();
  const rows = await db('media')
    .whereIn('id', ids)
    .select('id', 'thumbnail_path', 'original_filename');
  return new Map(rows.map((r) => [r.id, r]));
}

async function loadRelations(articleId) {
  const [cats, rubs, tags] = await Promise.all([
    db('article_categories').where('article_id', articleId).select('category_id', 'is_primary'),
    db('article_rubrics').where('article_id', articleId).pluck('rubric_id'),
    db('article_tags').where('article_id', articleId).pluck('tag_id'),
  ]);
  return {
    category_ids: cats.map((c) => c.category_id),
    primary_category_id: (cats.find((c) => c.is_primary) || {}).category_id || null,
    rubric_ids: rubs,
    tag_ids: tags,
  };
}

/**
 * Načíta súvisiace články pre danú článok ID s plnou title/slug informáciou.
 * Vráti pole v poradí display_order.
 */
async function loadRelatedArticles(articleId) {
  if (!articleId) return [];
  return await db('article_related as ar')
    .join('articles as a', 'ar.related_article_id', 'a.id')
    .where('ar.article_id', articleId)
    .select('a.id', 'a.title', 'a.slug', 'a.status', 'a.type', 'ar.display_order')
    .orderBy('ar.display_order', 'asc');
}

async function loadTaxonomyForForm() {
  const [rubs, cats, tagRows] = await Promise.all([
    db('rubrics').orderBy('display_order').orderBy('name').select('id', 'name'),
    db('categories').orderBy('path').select('id', 'name', 'path'),
    db('tags').orderBy('name').select('id', 'name', 'color'),
  ]);
  const categories = cats.map((c) => {
    const depth = (c.path.match(/\//g) || []).length;
    return { ...c, depth, label: '— '.repeat(depth) + c.name };
  });
  return { rubrics: rubs, categories, tags: tagRows };
}

async function syncRelations(
  trx,
  articleId,
  { categoryIds, primaryCategoryId, rubricIds, tagIds }
) {
  await trx('article_categories').where('article_id', articleId).del();
  await trx('article_rubrics').where('article_id', articleId).del();
  await trx('article_tags').where('article_id', articleId).del();
  if (categoryIds.length > 0) {
    const rows = categoryIds.map((cid) => ({
      article_id: articleId,
      category_id: cid,
      is_primary: cid === primaryCategoryId ? 1 : 0,
    }));
    await trx('article_categories').insert(rows);
  }
  if (rubricIds.length > 0) {
    await trx('article_rubrics').insert(
      rubricIds.map((rid) => ({ article_id: articleId, rubric_id: rid }))
    );
  }
  if (tagIds.length > 0) {
    await trx('article_tags').insert(tagIds.map((tid) => ({ article_id: articleId, tag_id: tid })));
  }
}

/**
 * Sync `article_related` — replace strategy.
 * relatedIds je pole v poradí ktoré chce admin (display_order = index).
 */
async function syncRelatedArticles(trx, articleId, relatedIds) {
  await trx('article_related').where('article_id', articleId).del();
  if (relatedIds.length === 0) return;

  // Verify že target articles existujú a nie sú v koši
  const validIds = await trx('articles')
    .whereIn('id', relatedIds)
    .whereNot('status', 'trash')
    .where('id', '!=', articleId) // safety
    .pluck('id');

  const validSet = new Set(validIds);
  const rows = [];
  let order = 0;
  for (const rid of relatedIds) {
    if (validSet.has(rid)) {
      rows.push({
        article_id: articleId,
        related_article_id: rid,
        display_order: order++,
      });
    }
  }
  if (rows.length > 0) {
    await trx('article_related').insert(rows);
  }
}

/** Kategórie, rubriky, tagy a súvisiace články z odoslaného formulára. */
function parseRelationsInput(body, articleId) {
  const categoryIds = articles.parseIdList(body.category_ids);
  const primary = Number(body.primary_category_id) || null;
  return {
    categoryIds,
    primaryCategoryId: categoryIds.includes(primary) ? primary : categoryIds[0] || null,
    rubricIds: articles.parseIdList(body.rubric_ids),
    tagIds: articles.parseIdList(body.tag_ids),
    relatedIds: articles.parseRelatedIds(body.related_ids, articleId),
  };
}

/** Overí, že všetko, na čo formulár odkazuje, ešte existuje. */
async function findMissingReferences(value, relations) {
  const errors = {};
  const check = async (table, ids, field, message) => {
    if (ids.length === 0) return;
    const row = await db(table).whereIn('id', ids).count({ c: '*' }).first();
    if (Number(row.c) !== ids.length) errors[field] = message;
  };
  const one = (id) => (id ? [id] : []);
  await Promise.all([
    check('media', one(value.cover_media_id), 'cover_media_id', 'Cover obrázok neexistuje.'),
    check('media', one(value.og_image_media_id), 'og_image_media_id', 'OG obrázok neexistuje.'),
    check('categories', relations.categoryIds, 'category_ids', 'Niektorá kategória neexistuje.'),
    check('rubrics', relations.rubricIds, 'rubric_ids', 'Niektorá rubrika neexistuje.'),
    check('tags', relations.tagIds, 'tag_ids', 'Niektorý tag neexistuje.'),
  ]);
  return errors;
}

/** Dátum publikovania: koncept a naplánovaný článok ho nemajú. */
function resolvePublishedAt(body, status, current = null) {
  if (status === 'draft' || status === 'scheduled') return null;
  const at = articles.parseLocalDatetime(body.published_at) || current;
  return at || (status === 'published' ? new Date() : null);
}

/** Znova zobrazí editor s tým, čo redaktor odoslal, a s chybami. */
async function renderFormWithErrors(req, res, { value, rawContent, relations, errors, existing }) {
  const content = blocks.sanitizeBlocks(rawContent || []).blocks;
  const mediaIds = content.filter((b) => b.type === 'image').map((b) => b.media_id);
  if (value.cover_media_id) mediaIds.push(value.cover_media_id);
  if (value.og_image_media_id) mediaIds.push(value.og_image_media_id);
  const mediaMap = await loadMediaMap(mediaIds);

  const relatedRows = await db('articles')
    .whereIn('id', relations.relatedIds)
    .select('id', 'title', 'slug', 'status', 'type');
  const relatedById = new Map(relatedRows.map((r) => [r.id, r]));
  const title = existing ? 'Upraviť: ' + existing.title : 'Nový článok';

  return res.status(400).render('admin/articles/edit', {
    title,
    currentPath: '/admin/articles',
    pageTitle: existing ? existing.title : title,
    article: {
      ...(existing || { id: null }),
      ...value,
      published_at: articles.parseLocalDatetime(req.body.published_at) || existing?.published_at,
    },
    content,
    mediaMap,
    coverMedia: mediaMap.get(value.cover_media_id) || null,
    ogMedia: mediaMap.get(value.og_image_media_id) || null,
    relations: {
      category_ids: relations.categoryIds,
      primary_category_id: relations.primaryCategoryId,
      rubric_ids: relations.rubricIds,
      tag_ids: relations.tagIds,
    },
    relatedArticles: relations.relatedIds.map((id) => relatedById.get(id)).filter(Boolean),
    taxonomy: await loadTaxonomyForForm(),
    errors,
    csrfToken: generateToken(req, res),
    isNew: !existing,
    aiEnabled: aiAssistant.isEnabled(),
    flash: {},
    utils: articles,
    revisionsList: existing ? await revisions.listRevisions(db, existing.id) : [],
    articleRankings: await previewArticleRankings(existing?.id, req.body),
  });
}

/** Stĺpce tabuľky articles, ktoré sa pri uložení aj autosave zapisujú rovnako. */
function articleColumns(value, cleanBlocks) {
  return {
    type: value.type,
    title: value.title,
    excerpt: value.excerpt,
    cover_media_id: value.cover_media_id,
    status: value.status,
    scheduled_at: value.scheduled_at,
    deleted_at: null, // uložením sa článok vráti z koša
    is_featured: value.is_featured,
    allow_comments: value.allow_comments,
    content: JSON.stringify(cleanBlocks),
    read_time_min: blocks.estimateReadTimeMin(cleanBlocks),
    search_text: blocks.extractSearchText(cleanBlocks),
    seo_title: value.seo_title,
    seo_description: value.seo_description,
    og_image_media_id: value.og_image_media_id,
    default_related_strategy: value.default_related_strategy,
  };
}

/** Uloží zmeny existujúceho článku so všetkým, čo k nemu patrí. */
async function updateArticle(trx, existing, { value, cleanBlocks, slug, relations, body }) {
  const { id } = existing;
  await trx('articles')
    .where('id', id)
    .update({
      ...articleColumns(value, cleanBlocks),
      slug,
      published_at: resolvePublishedAt(body, value.status, existing.published_at),
    });
  // Koncept ešte nikto nenavštívil, jeho starú adresu si nepamätáme
  if (existing.published_at) await recordSlugChange('article', id, existing.slug, slug, trx);
  await syncRelations(trx, id, relations);
  await mediaUsages.syncArticleMediaUsages(trx, id, {
    coverMediaId: value.cover_media_id,
    ogImageMediaId: value.og_image_media_id,
    blocks: cleanBlocks,
  });
  await saveArticleRankings(trx, id, body); // nič nerobí, ak ranking_json neprišiel
  await syncRelatedArticles(trx, id, relations.relatedIds);
}

// LIST
router.get('/', async (req, res, next) => {
  try {
    const tab = STATUS_TABS.find((t) => t.key === req.query.tab) || STATUS_TABS[0];
    const q = String(req.query.q || '').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const offset = (page - 1) * PER_PAGE;

    const buildWhere = (qb) => {
      if (tab.filter.status) qb.where('articles.status', tab.filter.status);
      if (tab.filter.excludeTrash) qb.whereNot('articles.status', 'trash');
      if (q) qb.where('articles.title', 'like', `%${q}%`);
      return qb;
    };

    const totalRow = await buildWhere(db('articles')).count({ c: '*' }).first();
    const total = Number(totalRow.c);
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    const rows = await buildWhere(
      db('articles')
        .leftJoin('users', 'articles.author_id', 'users.id')
        .select(
          'articles.id',
          'articles.title',
          'articles.slug',
          'articles.type',
          'articles.status',
          'articles.published_at',
          'articles.scheduled_at',
          'articles.updated_at',
          'articles.is_featured',
          'users.nickname as author_nickname'
        )
        .orderBy('articles.updated_at', 'desc')
        .limit(PER_PAGE)
        .offset(offset)
    );

    const counts = {};
    for (const t of STATUS_TABS) {
      const qb = db('articles');
      if (t.filter.status) qb.where('status', t.filter.status);
      if (t.filter.excludeTrash) qb.whereNot('status', 'trash');
      const r = await qb.count({ c: '*' }).first();
      counts[t.key] = Number(r.c);
    }

    res.render('admin/articles/index', {
      title: 'Články',
      currentPath: '/admin/articles',
      pageTitle: 'Články',
      articles: rows,
      tabs: STATUS_TABS,
      activeTab: tab.key,
      counts,
      query: { q, page, tab: tab.key },
      pagination: { total, totalPages, page, perPage: PER_PAGE },
      flash: buildFlash(req),
      csrfToken: generateToken(req, res),
    });
  } catch (err) {
    next(err);
  }
});

// NEW
router.get('/new', async (req, res, next) => {
  try {
    const taxo = await loadTaxonomyForForm();
    res.render('admin/articles/edit', {
      title: 'Nový článok',
      currentPath: '/admin/articles',
      pageTitle: 'Nový článok',
      article: {
        id: null,
        type: 'article',
        status: 'draft',
        title: '',
        slug: '',
        excerpt: '',
        cover_media_id: null,
        scheduled_at: null,
        is_featured: 0,
        published_at: null,
        seo_title: '',
        seo_description: '',
        og_image_media_id: null,
        default_related_strategy: 'both',
        allow_comments: 1,
      },
      aiEnabled: aiAssistant.isEnabled(),
      content: [],
      mediaMap: new Map(),
      coverMedia: null,
      ogMedia: null,
      relations: { category_ids: [], primary_category_id: null, rubric_ids: [], tag_ids: [] },
      relatedArticles: [],
      taxonomy: taxo,
      errors: {},
      csrfToken: generateToken(req, res),
      isNew: true,
      utils: articles,
      revisionsList: [],
      articleRankings: [],
    });
  } catch (err) {
    next(err);
  }
});

// CREATE
router.post('/', async (req, res, next) => {
  try {
    const { value, errors } = articles.validateArticleMeta(req.body, { isNew: true });
    const rawContent = articles.parseContentJson(req.body);
    if (rawContent === null) errors.content = 'Obsah článku je v zlom formáte.';
    const relations = parseRelationsInput(req.body, 0);
    const baseSlug = value.slug || articles.slugifyArticle(value.title);
    if (value.title && !baseSlug) errors.title = 'Z názvu sa nedá vygenerovať slug.';
    Object.assign(errors, await findMissingReferences(value, relations));
    if (Object.keys(errors).length > 0) {
      return await renderFormWithErrors(req, res, { value, rawContent, relations, errors });
    }

    const { blocks: cleanBlocks } = blocks.sanitizeBlocks(rawContent);
    const slug = await articles.ensureUniqueArticleSlug(db, baseSlug);

    const articleId = await db.transaction(async (trx) => {
      const [id] = await trx('articles').insert({
        ...articleColumns(value, cleanBlocks),
        slug,
        author_id: req.user.id,
        published_at: resolvePublishedAt(req.body, value.status),
      });
      await syncRelations(trx, id, relations);
      await mediaUsages.syncArticleMediaUsages(trx, id, {
        coverMediaId: value.cover_media_id,
        ogImageMediaId: value.og_image_media_id,
        blocks: cleanBlocks,
      });
      await saveArticleRankings(trx, id, req.body);
      await syncRelatedArticles(trx, id, relations.relatedIds);
      return id;
    });

    log.info('article created', { id: articleId, slug, userId: req.user.id });
    cache.clear();
    return res.redirect(`/admin/articles/${articleId}/edit?created=1`);
  } catch (err) {
    return next(err);
  }
});

// AI NÁVRH — SEO popis, perex a tagy (vypnuté bez ANTHROPIC_API_KEY)
router.post('/ai-suggest', async (req, res) => {
  if (!aiAssistant.isEnabled()) {
    return res.status(404).json({ error: 'AI pomocník nie je zapnutý.' });
  }
  const rawContent = articles.parseContentJson(req.body);
  const text = blocks.extractSearchText(blocks.sanitizeBlocks(rawContent || []).blocks);
  if (text.length < 200) {
    return res.status(400).json({ error: 'Najprv napíš aspoň pár viet článku.' });
  }
  try {
    const tags = await db('tags').orderBy('name').select('id', 'name');
    const suggestion = await aiAssistant.suggest({
      title: String(req.body.title || '').slice(0, 255),
      text,
      tags,
    });
    return res.json(suggestion);
  } catch (err) {
    log.warn('ai suggestion failed', { err: err.message });
    return res.status(502).json({
      error: err.userMessage || 'Návrh sa nepodarilo vytvoriť, skús to neskôr.',
    });
  }
});

// EDIT
router.get('/:id/edit', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.redirect('/admin/articles');

    const article = await db('articles').where('id', id).first();
    if (!article)
      return res.redirect('/admin/articles?err=' + encodeURIComponent('Článok nenájdený.'));

    let content = [];
    try {
      content =
        typeof article.content === 'string' ? JSON.parse(article.content) : article.content || [];
      if (!Array.isArray(content)) content = [];
    } catch {
      content = [];
    }

    const relations = await loadRelations(id);
    const taxo = await loadTaxonomyForForm();
    const mediaIds = content.filter((b) => b.type === 'image').map((b) => b.media_id);
    if (article.cover_media_id) mediaIds.push(article.cover_media_id);
    if (article.og_image_media_id) mediaIds.push(article.og_image_media_id);
    const mediaMap = await loadMediaMap(mediaIds);
    const coverMedia = article.cover_media_id ? mediaMap.get(article.cover_media_id) || null : null;
    const ogMedia = article.og_image_media_id
      ? mediaMap.get(article.og_image_media_id) || null
      : null;
    const revisionsList = await revisions.listRevisions(db, id);
    const relatedArticles = await loadRelatedArticles(id);
    const articleRankings = await loadArticleRankings(id);

    res.render('admin/articles/edit', {
      title: 'Upraviť: ' + article.title,
      currentPath: '/admin/articles',
      pageTitle: article.title,
      article,
      content,
      mediaMap,
      coverMedia,
      ogMedia,
      relations,
      relatedArticles,
      taxonomy: taxo,
      errors: {},
      csrfToken: generateToken(req, res),
      isNew: false,
      aiEnabled: aiAssistant.isEnabled(),
      flash: { created: !!req.query.created, updated: !!req.query.updated },
      utils: articles,
      revisionsList,
      articleRankings,
    });
  } catch (err) {
    next(err);
  }
});

// UPDATE
router.post('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.redirect('/admin/articles');

    const existing = await db('articles').where('id', id).first();
    if (!existing)
      return res.redirect('/admin/articles?err=' + encodeURIComponent('Článok nenájdený.'));

    const { value, errors } = articles.validateArticleMeta(req.body, { isNew: false });
    const rawContent = articles.parseContentJson(req.body);
    if (rawContent === null) errors.content = 'Obsah článku je v zlom formáte.';
    const relations = parseRelationsInput(req.body, id);
    let slug = value.slug || articles.slugifyArticle(value.title);
    if (value.title && !slug) errors.title = 'Z názvu sa nedá vygenerovať slug.';
    Object.assign(errors, await findMissingReferences(value, relations));
    if (Object.keys(errors).length > 0) {
      return await renderFormWithErrors(req, res, {
        value,
        rawContent,
        relations,
        errors,
        existing,
      });
    }

    const { blocks: cleanBlocks } = blocks.sanitizeBlocks(rawContent);
    if (slug !== existing.slug) slug = await articles.ensureUniqueArticleSlug(db, slug, id);

    await db.transaction(async (trx) => {
      await revisions.saveRevision(trx, existing, req.user.id);
      await updateArticle(trx, existing, {
        value,
        cleanBlocks,
        slug,
        relations,
        body: req.body,
      });
    });

    log.info('article updated + revision saved', { id, slug, userId: req.user.id });
    cache.clear();
    return res.redirect(`/admin/articles/${id}/edit?updated=1`);
  } catch (err) {
    return next(err);
  }
});

// REVISION restore
router.post('/:id/revisions/:revisionId/restore', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const revId = Number(req.params.revisionId);
    if (!Number.isInteger(id) || !Number.isInteger(revId)) return res.redirect('/admin/articles');

    const article = await db('articles').where('id', id).first();
    if (!article) return res.redirect('/admin/articles');

    const rev = await db('article_revisions').where('id', revId).where('article_id', id).first();
    if (!rev)
      return res.redirect(
        `/admin/articles/${id}/edit?err=` + encodeURIComponent('Revízia nenájdená.')
      );

    let revContent = [];
    try {
      revContent = typeof rev.content === 'string' ? JSON.parse(rev.content) : rev.content || [];
      if (!Array.isArray(revContent)) revContent = [];
    } catch {
      revContent = [];
    }
    const { blocks: cleanBlocks } = blocks.sanitizeBlocks(revContent);
    const searchText = blocks.extractSearchText(cleanBlocks);

    await db.transaction(async (trx) => {
      await revisions.saveRevision(trx, article, req.user.id);
      await trx('articles')
        .where('id', id)
        .update({
          title: rev.title,
          content: JSON.stringify(cleanBlocks),
          read_time_min: blocks.estimateReadTimeMin(cleanBlocks),
          excerpt: rev.excerpt,
          search_text: searchText,
        });
      await mediaUsages.syncArticleMediaUsages(trx, id, {
        coverMediaId: article.cover_media_id,
        ogImageMediaId: article.og_image_media_id,
        blocks: cleanBlocks,
      });
    });

    log.info('article revision restored', { id, revisionId: revId, userId: req.user.id });
    cache.clear();
    res.redirect(`/admin/articles/${id}/edit?updated=1`);
  } catch (err) {
    next(err);
  }
});

// TRASH / RESTORE / DELETE
router.post('/:id/trash', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.redirect('/admin/articles');
    const a = await db('articles').where('id', id).first();
    if (!a) return res.redirect('/admin/articles');
    await db('articles').where('id', id).update({ status: 'trash', deleted_at: new Date() });
    log.info('article trashed', { id, userId: req.user.id });
    cache.clear();
    res.redirect('/admin/articles?trashed=1');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/restore', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.redirect('/admin/articles');
    const a = await db('articles').where('id', id).first();
    if (!a || a.status !== 'trash') return res.redirect('/admin/articles');
    await db('articles').where('id', id).update({ status: 'draft', deleted_at: null });
    log.info('article restored', { id, userId: req.user.id });
    cache.clear();
    res.redirect('/admin/articles?tab=draft&restored=1');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/delete', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.redirect('/admin/articles');
    const a = await db('articles').where('id', id).first();
    if (!a) return res.redirect('/admin/articles');
    if (a.status !== 'trash') {
      return res.redirect(
        '/admin/articles?err=' + encodeURIComponent('Najprv presuň článok do koša.')
      );
    }
    await db('articles').where('id', id).del();
    log.info('article permanently deleted', { id, userId: req.user.id });
    cache.clear();
    res.redirect('/admin/articles?tab=trash&deleted=1');
  } catch (err) {
    next(err);
  }
});

// AUTOSAVE (AJAX, bez revízie)
router.post('/:id/autosave', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Neplatné ID' });

    const existing = await db('articles').where('id', id).first();
    if (!existing) return res.status(404).json({ error: 'Článok nenájdený' });
    if (existing.status === 'trash') {
      return res.status(409).json({ error: 'Článok je v koši, najprv ho obnov.' });
    }

    const { value, errors } = articles.validateArticleMeta(req.body, { isNew: false });
    const rawContent = articles.parseContentJson(req.body);
    // Prázdny alebo poškodený obsah nesmie prepísať uložený článok
    if (rawContent === null || req.body.content_json === undefined) {
      errors.content = 'Obsah článku je v zlom formáte.';
    }
    const relations = parseRelationsInput(req.body, id);
    Object.assign(errors, await findMissingReferences(value, relations));
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ error: Object.values(errors)[0], errors });
    }

    const { blocks: cleanBlocks } = blocks.sanitizeBlocks(rawContent);
    let slug = value.slug || existing.slug;
    if (slug !== existing.slug) slug = await articles.ensureUniqueArticleSlug(db, slug, id);

    await db.transaction((trx) =>
      updateArticle(trx, existing, { value, cleanBlocks, slug, relations, body: req.body })
    );

    cache.clear();
    return res.json({ ok: true });
  } catch (err) {
    log.error('article autosave failed', { err: err.message, stack: err.stack });
    return res.status(500).json({ error: 'Autosave zlyhal' });
  }
});

module.exports = router;

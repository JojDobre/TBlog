'use strict';

const fs = require('fs/promises');
const path = require('path');

const express = require('express');
const multer = require('multer');

const db = require('../db');
const log = require('../logger');
const media = require('../utils/media');
const config = require('../../../config');
const { requireAuth, requireRole } = require('../middleware/auth');
const { validateRequest } = require('../middleware/csrf');

const { countMediaUsages } = require('../utils/media-usages');

const router = express.Router();

router.use(requireAuth());
router.use(requireRole('admin', 'editor'));

const TEMP_DIR = path.join(config.paths.uploads, 'temp');
fs.mkdir(TEMP_DIR, { recursive: true }).catch(() => {});

const PER_PAGE = 24;
const MAX_FILES_PER_UPLOAD = 20;

const upload = multer({
  dest: TEMP_DIR,
  limits: {
    fileSize: config.uploads.image.maxSizeBytes,
    files: MAX_FILES_PER_UPLOAD,
  },
  fileFilter: (req, file, cb) => {
    if (config.uploads.image.allowedMimes.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Nepodporovaný typ: ' + file.originalname));
  },
});

// GET /
router.get('/', async (req, res, next) => {
  try {
    const q = String(req.query.q || '')
      .trim()
      .slice(0, 100);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const offset = (page - 1) * PER_PAGE;

    let baseQuery = db('media');
    if (q) {
      // LIKE namiesto fulltextu: ten padal na znakoch + - " ( ) v názvoch súborov
      const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      baseQuery = baseQuery.where((qb) => {
        for (const column of ['original_filename', 'alt_text', 'caption']) {
          qb.orWhere(`media.${column}`, 'like', pattern);
        }
      });
    }

    const [{ total }, items] = await Promise.all([
      baseQuery.clone().count({ total: '*' }).first(),
      baseQuery
        .clone()
        .leftJoin('users', 'media.uploader_id', 'users.id')
        .select('media.*', 'users.nickname as uploader_nickname')
        .orderBy('media.created_at', 'desc')
        .limit(PER_PAGE)
        .offset(offset),
    ]);

    const totalCount = Number(total) || 0;
    const totalPages = Math.max(1, Math.ceil(totalCount / PER_PAGE));

    const usageCounts = await countMediaUsages(
      db,
      items.map((i) => i.id)
    );
    items.forEach((i) => {
      i.usage_count = usageCounts.get(Number(i.id)) || 0;
    });

    res.render('admin/media/index', {
      title: 'Médiá',
      items,
      q,
      page,
      totalPages,
      totalCount,
      flash: {
        uploadedCount: parseInt(req.query.uploaded, 10) || 0,
        deleted: req.query.deleted === '1',
        saved: req.query.saved === '1',
        err: typeof req.query.err === 'string' ? req.query.err : null,
      },
      maxSizeMb: Math.floor(config.uploads.image.maxSizeBytes / (1024 * 1024)),
      maxFiles: MAX_FILES_PER_UPLOAD,
    });
  } catch (err) {
    next(err);
  }
});

// POST /upload — multi-file s lepšou error handling
router.post(
  '/upload',
  (req, res, next) => {
    upload.array('files', MAX_FILES_PER_UPLOAD)(req, res, (err) => {
      if (err) {
        log.warn('media upload multer error', { code: err.code, msg: err.message });
        return res.redirect(
          '/admin/media?err=' + encodeURIComponent(media.uploadErrorMessage(err))
        );
      }
      next();
    });
  },
  async (req, res, next) => {
    if (!validateRequest(req)) {
      if (req.files) for (const f of req.files) await fs.unlink(f.path).catch(() => {});
      return res.redirect('/admin/media?err=' + encodeURIComponent('Neplatný CSRF token.'));
    }
    next();
  },
  async (req, res) => {
    const files = req.files || [];
    if (files.length === 0) {
      return res.redirect('/admin/media?err=' + encodeURIComponent('Žiadny súbor nebol odoslaný.'));
    }

    let okCount = 0;
    const errors = [];

    for (const file of files) {
      try {
        await media.processImageUpload({
          file,
          uploaderId: req.user.id,
          altText: req.body.alt_text || null,
          caption: req.body.caption || null,
        });
        okCount++;
      } catch (err) {
        await fs.unlink(file.path).catch(() => {});
        errors.push(`${file.originalname}: ${err.message}`);
        log.warn('media upload failed', { file: file.originalname, err: err.message });
      }
    }

    log.info('media batch uploaded', { count: okCount, total: files.length, userId: req.user.id });

    const params = new URLSearchParams();
    if (okCount > 0) params.set('uploaded', String(okCount));
    if (errors.length > 0) params.set('err', errors.slice(0, 3).join('; '));

    res.redirect('/admin/media?' + params.toString());
  }
);

// GET /:id/edit
router.get('/:id/edit', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.redirect('/admin/media');

    const item = await db('media')
      .leftJoin('users', 'media.uploader_id', 'users.id')
      .select('media.*', 'users.nickname as uploader_nickname')
      .where('media.id', id)
      .first();

    if (!item) return res.redirect('/admin/media');
    res.render('admin/media/edit', { title: 'Úprava média', item, error: null });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/edit', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.redirect('/admin/media');

    const { alt_text = '', caption = '' } = req.body;
    await db('media')
      .where('id', id)
      .update({
        alt_text: String(alt_text).trim().slice(0, 255) || null,
        caption: String(caption).trim().slice(0, 1000) || null,
      });
    res.redirect('/admin/media?saved=1');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/delete', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.redirect('/admin/media');

    const usage = await countMediaUsages(db, [id], { deep: true });
    if (usage.get(id) > 0) {
      return res.redirect('/admin/media?err=' + encodeURIComponent('Médium sa používa.'));
    }

    const m = await db('media').where('id', id).first();
    if (!m) return res.redirect('/admin/media');

    await media.deleteMediaFiles(m);
    await db('media').where('id', id).del();
    res.redirect('/admin/media?deleted=1');
  } catch (err) {
    next(err);
  }
});

module.exports = router;

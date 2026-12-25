'use strict';

const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { generateToken } = require('../middleware/csrf');

const router = express.Router();
router.use(requireAuth());
router.use(requireRole('admin', 'editor'));

/** Spoločná kontrola šablóny pre formulár aj uloženie z editora. */
function validateTemplate(body) {
  const errors = {};
  const value = {
    name: String(body.name || '').trim(),
    icon: String(body.icon || '').trim() || 'bi-file-earmark-text',
    type: body.type === 'review' ? 'review' : 'article',
    blocks_json: String(body.blocks_json || '[]'),
    display_order: Math.min(Math.max(parseInt(body.display_order, 10) || 0, 0), 99999),
  };
  if (!value.name) errors.name = 'Názov je povinný.';
  else if (value.name.length > 120) errors.name = 'Názov môže mať max 120 znakov.';
  if (!/^bi-[a-z0-9-]{1,36}$/.test(value.icon)) value.icon = 'bi-file-earmark-text';
  try {
    if (!Array.isArray(JSON.parse(value.blocks_json))) throw new Error('not an array');
  } catch {
    errors.blocks_json = 'Neplatný JSON.';
    value.blocks_json = '[]';
  }
  return { value, errors };
}

// LIST
router.get('/', async (req, res, next) => {
  try {
    const templates = await db('article_templates').orderBy('display_order').orderBy('name');
    res.render('admin/templates/index', {
      title: 'Šablóny článkov',
      templates,
      csrfToken: generateToken(req, res),
      flash: req.query.saved ? 'Uložené.' : req.query.deleted ? 'Šablóna odstránená.' : null,
    });
  } catch (err) {
    next(err);
  }
});

// NEW
router.get('/new', async (req, res, next) => {
  try {
    res.render('admin/templates/edit', {
      title: 'Nová šablóna',
      template: {
        id: null,
        name: '',
        icon: 'bi-file-earmark-text',
        type: 'article',
        blocks_json: '[]',
        display_order: 0,
      },
      csrfToken: generateToken(req, res),
      isNew: true,
      errors: {},
    });
  } catch (err) {
    next(err);
  }
});

// CREATE
router.post('/', async (req, res, next) => {
  try {
    const { value, errors } = validateTemplate(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).render('admin/templates/edit', {
        title: 'Nová šablóna',
        template: { id: null, ...value },
        csrfToken: generateToken(req, res),
        isNew: true,
        errors,
      });
    }
    await db('article_templates').insert(value);
    res.redirect('/admin/templates?saved=1');
  } catch (err) {
    next(err);
  }
});

// EDIT
router.get('/:id/edit', async (req, res, next) => {
  try {
    const template = await db('article_templates').where('id', req.params.id).first();
    if (!template) return res.redirect('/admin/templates');
    res.render('admin/templates/edit', {
      title: 'Upraviť: ' + template.name,
      template,
      csrfToken: generateToken(req, res),
      isNew: false,
      errors: {},
    });
  } catch (err) {
    next(err);
  }
});

// UPDATE
router.post('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const existing = await db('article_templates').where('id', id).first();
    if (!existing) return res.redirect('/admin/templates');
    const { value, errors } = validateTemplate(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).render('admin/templates/edit', {
        title: 'Upraviť: ' + existing.name,
        template: { ...existing, ...value },
        csrfToken: generateToken(req, res),
        isNew: false,
        errors,
      });
    }
    await db('article_templates').where('id', id).update(value);
    res.redirect('/admin/templates?saved=1');
  } catch (err) {
    next(err);
  }
});

// DELETE
router.post('/:id/delete', async (req, res, next) => {
  try {
    await db('article_templates').where('id', req.params.id).del();
    res.redirect('/admin/templates?deleted=1');
  } catch (err) {
    next(err);
  }
});

// API — JSON list for editor dropdown
router.get('/api/list', async (req, res, next) => {
  try {
    const rows = await db('article_templates').orderBy('display_order').orderBy('name');
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        icon: r.icon,
        type: r.type,
        blocks: JSON.parse(r.blocks_json || '[]'),
      }))
    );
  } catch (err) {
    next(err);
  }
});

// API — save from editor ("Uložiť ako šablónu")
router.post('/api/save-from-editor', async (req, res, next) => {
  try {
    const { value, errors } = validateTemplate({
      ...req.body,
      icon: req.body.type === 'review' ? 'bi-star' : '',
    });
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ error: Object.values(errors)[0] });
    }
    const [id] = await db('article_templates').insert(value);
    res.json({ ok: true, id });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

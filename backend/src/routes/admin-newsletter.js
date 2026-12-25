/**
 * Admin newsletter routes  (mounted at /admin/newsletter)
 *
 * GET  /           — zoznam subscribers
 * GET  /emails     — JSON pole emailov (pre kopírovanie)
 * POST /:id/delete — zmazanie subscribera
 *
 * Kampane:
 * GET  /campaigns             — zoznam a formulár novej kampane
 * GET  /campaigns/new, /campaigns/:id
 * POST /campaigns, /campaigns/:id            — uloženie konceptu
 * POST /campaigns/:id/test | /send | /delete
 */

'use strict';

const express = require('express');
const db = require('../db');
const log = require('../logger');
const { requireAuth, requireRole } = require('../middleware/auth');
const { generateToken } = require('../middleware/csrf');
const articlesUtil = require('../utils/articles');
const mailer = require('../utils/mailer');
const sender = require('../integrations/newsletter-sender');

const router = express.Router();
router.use(requireAuth());
router.use(requireRole('admin'));

const PER_PAGE = 50;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildFlash(req) {
  return {
    success: req.query.success ? String(req.query.success) : null,
    err: req.query.err ? String(req.query.err) : null,
  };
}

// ---------------------------------------------------------------------------
// LIST
// ---------------------------------------------------------------------------

const TABS = [
  { key: 'all', label: 'Všetci' },
  { key: 'active', label: 'Aktívni' },
  { key: 'pending', label: 'Nepotvrdení' },
  { key: 'unsubscribed', label: 'Odhlásení' },
];

router.get('/', async (req, res, next) => {
  try {
    const activeTab = TABS.find((t) => t.key === req.query.tab)?.key || 'all';
    const q = String(req.query.q || '').trim().slice(0, 200);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const offset = (page - 1) * PER_PAGE;

    const buildWhere = (qb) => {
      if (activeTab === 'active') qb.where('is_active', true);
      if (activeTab === 'pending') qb.where('is_active', false).whereNull('unsubscribed_at');
      if (activeTab === 'unsubscribed') qb.where('is_active', false).whereNotNull('unsubscribed_at');
      if (q) qb.where('email', 'like', `%${q}%`);
      return qb;
    };

    const countRow = await buildWhere(db('newsletter_subscribers')).count({ c: '*' }).first();
    const total = Number(countRow.c);
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    const rows = await buildWhere(db('newsletter_subscribers'))
      .orderBy('subscribed_at', 'desc')
      .limit(PER_PAGE)
      .offset(offset);

    // Tab counts
    const countRows = await db('newsletter_subscribers')
      .select(
        db.raw('COUNT(*) as `all`'),
        db.raw('COALESCE(SUM(is_active = 1), 0) as active'),
        db.raw('COALESCE(SUM(is_active = 0 AND unsubscribed_at IS NULL), 0) as pending'),
        db.raw('COALESCE(SUM(is_active = 0 AND unsubscribed_at IS NOT NULL), 0) as unsubscribed')
      )
      .first();
    const counts = Object.fromEntries(Object.entries(countRows).map(([k, v]) => [k, Number(v)]));

    res.render('admin/newsletter/index', {
      title: 'Newsletter',
      currentPath: '/admin/newsletter',
      pageTitle: 'Newsletter',
      subscribers: rows,
      tabs: TABS,
      activeTab,
      counts,
      query: { q, page, tab: activeTab },
      pagination: { total, totalPages, page, perPage: PER_PAGE },
      flash: buildFlash(req),
      csrfToken: generateToken(req, res),
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// GET /emails — JSON pole aktívnych emailov
// ---------------------------------------------------------------------------

router.get('/emails', async (req, res, next) => {
  try {
    const rows = await db('newsletter_subscribers')
      .where('is_active', true)
      .select('email')
      .orderBy('email');
    const emails = rows.map((r) => r.email);
    res.json({ count: emails.length, emails });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Kampane
// ---------------------------------------------------------------------------

const redirectTo = (res, path, params) => res.redirect(path + '?' + new URLSearchParams(params));

const countActive = async () =>
  Number(
    (await db('newsletter_subscribers').where('is_active', true).count({ c: '*' }).first()).c
  );

async function renderCampaignForm(req, res, campaign, { status = 200, error = null } = {}) {
  const selected = campaign.article_ids;
  const recent = await db('articles')
    .where('status', 'published')
    .orderBy('published_at', 'desc')
    .limit(30)
    .select('id', 'title', 'published_at');
  const missing = selected.filter((id) => !recent.some((a) => a.id === id));
  const older = missing.length
    ? await db('articles').whereIn('id', missing).select('id', 'title', 'published_at')
    : [];
  const sends = campaign.id
    ? await db('newsletter_sends')
        .where('campaign_id', campaign.id)
        .groupBy('status')
        .select('status')
        .count({ c: '*' })
    : [];

  res.status(status).render('admin/newsletter/campaign', {
    title: campaign.id ? campaign.subject : 'Nový newsletter',
    currentPath: '/admin/newsletter',
    pageTitle: 'Newsletter',
    campaign,
    articles: [...older, ...recent],
    sends: Object.fromEntries(sends.map((r) => [r.status, Number(r.c)])),
    activeCount: await countActive(),
    mailerEnabled: mailer.isEnabled(),
    flash: { ...buildFlash(req), ...(error && { err: error }) },
    csrfToken: generateToken(req, res),
  });
}

function readCampaign(body) {
  return {
    subject: String(body.subject || '').trim(),
    intro: String(body.intro || '').trim(),
    article_ids: articlesUtil.parseIdList(body.article_ids).slice(0, 20),
  };
}

function campaignError({ subject, intro, article_ids: ids }) {
  if (!subject || subject.length > 200) return 'Zadaj predmet (najviac 200 znakov).';
  if (intro.length > 10_000) return 'Úvodný text je príliš dlhý.';
  if (!intro && ids.length === 0) return 'Napíš úvodný text alebo vyber aspoň jeden článok.';
  return null;
}

const toRow = (c) => ({ ...c, article_ids: JSON.stringify(c.article_ids) });

async function loadCampaign(req, res) {
  const campaign = await db('newsletter_campaigns')
    .where('id', Number(req.params.id) || 0)
    .first();
  if (!campaign) {
    redirectTo(res, '/admin/newsletter/campaigns', { err: 'Newsletter neexistuje.' });
    return null;
  }
  return { ...campaign, article_ids: sender.articleIds(campaign) };
}

router.get('/campaigns', async (req, res, next) => {
  try {
    const campaigns = await db('newsletter_campaigns as c')
      .select('c.*')
      .select(
        db('newsletter_sends')
          .whereRaw('campaign_id = c.id')
          .where('status', 'sent')
          .count('*')
          .as('sent_count')
      )
      .orderBy('c.id', 'desc')
      .limit(100);
    res.render('admin/newsletter/campaigns', {
      title: 'Odoslané newslettre',
      currentPath: '/admin/newsletter',
      pageTitle: 'Newsletter',
      campaigns,
      mailerEnabled: mailer.isEnabled(),
      flash: buildFlash(req),
      csrfToken: generateToken(req, res),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/campaigns/new', async (req, res, next) => {
  try {
    await renderCampaignForm(req, res, {
      id: null,
      status: 'draft',
      subject: '',
      intro: '',
      article_ids: [],
    });
  } catch (err) {
    next(err);
  }
});

router.get('/campaigns/:id', async (req, res, next) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (campaign) await renderCampaignForm(req, res, campaign);
  } catch (err) {
    next(err);
  }
});

router.post('/campaigns', async (req, res, next) => {
  try {
    const data = readCampaign(req.body);
    const error = campaignError(data);
    if (error) {
      const draft = { id: null, status: 'draft', ...data };
      return await renderCampaignForm(req, res, draft, { status: 400, error });
    }
    const [id] = await db('newsletter_campaigns').insert({
      ...toRow(data),
      created_by: req.user.id,
    });
    return redirectTo(res, `/admin/newsletter/campaigns/${id}`, { success: 'Koncept je uložený.' });
  } catch (err) {
    return next(err);
  }
});

router.post('/campaigns/:id', async (req, res, next) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return undefined;
    const path = `/admin/newsletter/campaigns/${campaign.id}`;
    const data = readCampaign(req.body);
    const error = campaignError(data);
    if (error) {
      return await renderCampaignForm(req, res, { ...campaign, ...data }, { status: 400, error });
    }
    const updated = await db('newsletter_campaigns')
      .where({ id: campaign.id, status: 'draft' })
      .update(toRow(data));
    return updated
      ? redirectTo(res, path, { success: 'Koncept je uložený.' })
      : redirectTo(res, path, { err: 'Odoslaný newsletter sa už nedá meniť.' });
  } catch (err) {
    return next(err);
  }
});

router.post('/campaigns/:id/test', async (req, res, next) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return undefined;
    const path = `/admin/newsletter/campaigns/${campaign.id}`;
    if (!mailer.isEnabled()) {
      return redirectTo(res, path, { err: 'Odosielanie e-mailov nie je nastavené.' });
    }
    try {
      await sender.sendTest(campaign, req.user.email);
    } catch (err) {
      log.warn('newsletter test failed', { err: err.message });
      return redirectTo(res, path, { err: 'Test sa neodoslal: ' + err.message });
    }
    return redirectTo(res, path, { success: 'Test je odoslaný na tvoj e-mail.' });
  } catch (err) {
    return next(err);
  }
});

router.post('/campaigns/:id/send', async (req, res, next) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return undefined;
    const path = `/admin/newsletter/campaigns/${campaign.id}`;
    if (!mailer.isEnabled()) {
      return redirectTo(res, path, { err: 'Odosielanie e-mailov nie je nastavené.' });
    }
    if ((await countActive()) === 0) {
      return redirectTo(res, path, { err: 'Nemáš žiadnych aktívnych odberateľov.' });
    }
    const count = await sender.queueCampaign(campaign.id);
    if (count === null) return redirectTo(res, path, { err: 'Newsletter už bol odoslaný.' });
    log.info('newsletter campaign queued', { id: campaign.id, count, userId: req.user.id });
    return redirectTo(res, path, { success: `Newsletter sa odosiela, príjemcov: ${count}.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/campaigns/:id/delete', async (req, res, next) => {
  try {
    const deleted = await db('newsletter_campaigns')
      .where('id', Number(req.params.id) || 0)
      .whereNot('status', 'sending')
      .del();
    redirectTo(
      res,
      '/admin/newsletter/campaigns',
      deleted ? { success: 'Newsletter je zmazaný.' } : { err: 'Prebiehajúce odosielanie sa nedá zmazať.' }
    );
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// DELETE subscriber
// ---------------------------------------------------------------------------

router.post('/:id/delete', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.redirect('/admin/newsletter?err=Neplatné ID');

    await db('newsletter_subscribers').where('id', id).del();
    log.info('newsletter subscriber deleted', { id, adminId: req.user.id });
    res.redirect('/admin/newsletter?success=Subscriber bol zmazaný');
  } catch (err) {
    next(err);
  }
});

module.exports = router;

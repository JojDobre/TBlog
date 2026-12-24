/**
 * Odosielanie newslettera — kampaň sa rozpošle po dávkach z cronu.
 *
 * Každý odberateľ má v `newsletter_sends` jeden riadok na kampaň, takže reštart
 * servera nikomu nepošle e-mail dvakrát.
 */

'use strict';

const db = require('../db');
const log = require('../logger');
const config = require('../../../config');
const mailer = require('../utils/mailer');
const { ApiError } = require('../utils/http');

const BATCH_SIZE = 50;
const { escapeHtml } = mailer;

const unsubscribeUrl = (token) => `${config.app.baseUrl}/newsletter/odhlasit/${token}`;

async function loadArticles(ids) {
  if (!ids.length) return [];
  const rows = await db('articles')
    .leftJoin('media', 'articles.cover_media_id', 'media.id')
    .whereIn('articles.id', ids)
    .where('articles.status', 'published')
    .select(
      'articles.id',
      'articles.title',
      'articles.slug',
      'articles.excerpt',
      'media.medium_path',
      'media.thumbnail_path'
    );
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return ids.map((id) => byId.get(Number(id))).filter(Boolean);
}

function articleIds(campaign) {
  const ids =
    typeof campaign.article_ids === 'string'
      ? JSON.parse(campaign.article_ids)
      : campaign.article_ids;
  return Array.isArray(ids) ? ids : [];
}

/** Zostaví e-mail pre jedného príjemcu. */
function buildMessage(campaign, articles, unsubscribe) {
  const base = config.app.baseUrl || '';
  const intro = String(campaign.intro || '').trim();
  const paragraphs = intro ? intro.split(/\n\s*\n/) : [];

  const articlesHtml = articles
    .map((a) => {
      const url = escapeHtml(`${base}/clanok/${a.slug}`);
      const img = a.medium_path || a.thumbnail_path;
      return (
        '<div style="margin:24px 0 0;padding:24px 0 0;border-top:1px solid #e3e8e5">' +
        (img
          ? `<a href="${url}"><img src="${escapeHtml(`${base}/uploads/${img}`)}" alt="" width="552" style="width:100%;height:auto;border-radius:8px;display:block"></a>`
          : '') +
        `<h2 style="font-size:18px;line-height:1.35;margin:14px 0 6px"><a href="${url}" style="color:#1b2420;text-decoration:none">${escapeHtml(a.title)}</a></h2>` +
        (a.excerpt ? `<p style="margin:0 0 8px">${escapeHtml(a.excerpt)}</p>` : '') +
        `<a href="${url}" style="color:#14804a;font-weight:bold">Čítať článok</a></div>`
      );
    })
    .join('');

  return {
    subject: campaign.subject,
    html: mailer.layout({
      title: campaign.subject,
      bodyHtml:
        paragraphs.map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('') +
        articlesHtml,
      footerHtml:
        'Tento e-mail dostávaš, lebo odoberáš náš newsletter. ' +
        `<a href="${escapeHtml(unsubscribe)}" style="color:#66736d">Odhlásiť sa z odberu</a>`,
    }),
    text:
      (intro ? intro + '\n\n' : '') +
      articles.map((a) => `${a.title}\n${base}/clanok/${a.slug}`).join('\n\n') +
      `\n\nOdhlásiť sa z odberu: ${unsubscribe}`,
    headers: {
      'List-Unsubscribe': `<${unsubscribe}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

async function sendTest(campaign, to) {
  const articles = await loadArticles(articleIds(campaign));
  const message = buildMessage(campaign, articles, config.app.baseUrl + '/newsletter');
  await mailer.send({ ...message, subject: '[Test] ' + message.subject, to });
}

/** Zaradí kampaň na odoslanie všetkým aktívnym odberateľom. Vráti ich počet. */
async function queueCampaign(campaignId) {
  return db.transaction(async (trx) => {
    const claimed = await trx('newsletter_campaigns')
      .where({ id: campaignId, status: 'draft' })
      .update({ status: 'sending', started_at: new Date() });
    if (!claimed) return null;
    await trx.raw(
      `INSERT INTO newsletter_sends (campaign_id, subscriber_id)
       SELECT ?, id FROM newsletter_subscribers WHERE is_active = 1`,
      [campaignId]
    );
    const row = await trx('newsletter_sends')
      .where('campaign_id', campaignId)
      .count({ c: '*' })
      .first();
    return Number(row.c);
  });
}

/** Chyby na strane účtu služby (limit, kľúč, výpadok) — skúsime to neskôr. */
const isTemporary = (err) =>
  !(err instanceof ApiError) || err.status === 429 || err.status >= 500 || [401, 402, 403].includes(err.status);

const setStatus = (id, status, error = null) =>
  db('newsletter_sends').where('id', id).update({ status, error });

let running = false;

/** Jedna dávka; volá cron každú minútu. */
async function processQueue() {
  if (running || !mailer.isEnabled()) return;
  running = true;
  try {
    // Ak server spadol uprostred odosielania, nevieme, či e-mail odišiel —
    // radšej ho neposielame druhýkrát
    await db('newsletter_sends')
      .where('status', 'sending')
      .where('updated_at', '<', new Date(Date.now() - 10 * 60_000))
      .update({ status: 'failed', error: 'Prerušené reštartom servera' });

    const campaign = await db('newsletter_campaigns')
      .where('status', 'sending')
      .orderBy('started_at')
      .first();
    if (!campaign) return;

    const queue = await db('newsletter_sends as s')
      .join('newsletter_subscribers as n', 's.subscriber_id', 'n.id')
      .where({ 's.campaign_id': campaign.id, 's.status': 'queued' })
      .orderBy('s.id')
      .limit(BATCH_SIZE)
      .select('s.id', 'n.email', 'n.unsubscribe_token', 'n.is_active');

    const articles = await loadArticles(articleIds(campaign));
    for (const item of queue) {
      if (!item.is_active) {
        await setStatus(item.id, 'skipped'); // medzitým sa odhlásil
        continue;
      }
      await setStatus(item.id, 'sending');
      try {
        const message = buildMessage(campaign, articles, unsubscribeUrl(item.unsubscribe_token));
        await mailer.send({ ...message, to: item.email });
        await setStatus(item.id, 'sent');
      } catch (err) {
        if (isTemporary(err)) {
          await setStatus(item.id, 'queued', err.message.slice(0, 255));
          log.warn('newsletter paused, will retry', { campaignId: campaign.id, err: err.message });
          return;
        }
        await setStatus(item.id, 'failed', err.message.slice(0, 255));
      }
    }

    const left = await db('newsletter_sends')
      .where('campaign_id', campaign.id)
      .whereIn('status', ['queued', 'sending'])
      .first('id');
    if (!left) {
      await db('newsletter_campaigns')
        .where('id', campaign.id)
        .update({ status: 'sent', finished_at: new Date() });
      log.info('newsletter campaign finished', { campaignId: campaign.id });
    }
  } finally {
    running = false;
  }
}

module.exports = { buildMessage, loadArticles, articleIds, sendTest, queueCampaign, processQueue };

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const zlib = require('zlib');
const h = require('./helper');
const cache = require('../src/utils/cache');
const statsAggregation = require('../src/cron/stats-aggregation');
const scheduledPublish = require('../src/cron/scheduled-publish');
const sender = require('../src/integrations/newsletter-sender');
const feeds = require('../src/integrations/affiliate-feeds');
const google = require('../src/integrations/google');
const { runBackup } = require('../src/utils/backup');

const { Client, db } = h;
const admin = new Client();
const editor = new Client();
const reader = new Client();
const other = new Client();
let adminId;
let articleId;

before(async () => {
  await h.start();
  adminId = await h.createUser('admin', 'admin');
  await h.createUser('editor', 'editor');
  await h.createUser('citatel');
  await h.createUser('druhy');
  articleId = await h.createArticle(adminId, {
    content: [{ type: 'paragraph', text: 'Skúšobný odsek o telefónoch.' }],
    search_text: 'Skúšobný odsek o telefónoch.',
  });
  await admin.login('admin');
  await editor.login('editor');
  await reader.login('citatel');
  await other.login('druhy');
});
after(h.stop);

const articleForm = (fields = {}) => ({
  title: 'Testovací článok',
  type: 'article',
  status: 'published',
  slug: 'testovaci-clanok',
  allow_comments: '1',
  default_related_strategy: 'both',
  content_json: JSON.stringify([{ type: 'paragraph', text: 'Skúšobný odsek o telefónoch.' }]),
  ...fields,
});

test('verejné stránky fungujú aj na čerstvej inštalácii', async () => {
  const c = new Client();
  for (const url of [
    '/',
    '/kategorie',
    '/rubriky',
    '/tagy',
    '/rebricky',
    '/hladaj?q=x',
    '/login',
    '/register',
    '/forgot',
    '/ulozene',
    '/rss',
    '/sitemap.xml',
    '/robots.txt',
    '/health',
    '/clanok/testovaci-clanok',
    '/kategorie?page=99999999999999999999',
    '/hladaj?q=a&q=b',
  ]) {
    assert.equal((await c.get(url)).status, 200, url);
  }
  assert.equal((await c.get('/neexistuje')).status, 404);
});

test('administrácia sa načíta celá', async () => {
  for (const url of [
    'dashboard',
    'stats',
    'articles',
    'articles/new',
    `articles/${articleId}/edit`,
    'media',
    'rubrics',
    'tags',
    'categories',
    'rankings',
    'comments',
    'pages',
    'messages',
    'users',
    'banners',
    'templates',
    'newsletter',
    'newsletter/campaigns',
    'newsletter/campaigns/new',
    'newsletter/emails',
    'feeds',
    'settings',
    'navigation',
  ]) {
    assert.equal((await admin.get('/admin/' + url)).status, 200, url);
  }
});

test('odkazy v sitemape a RSS sú z BASE_URL', async () => {
  const c = new Client();
  for (const url of ['/sitemap.xml', '/rss']) {
    const res = await c.get(url, { headers: { 'x-forwarded-host': 'evil.sk' } });
    assert.match(res.text, /https:\/\/web\.test\/clanok\/testovaci-clanok/);
    assert.doesNotMatch(res.text, /evil\.sk/);
  }
});

test('vyhľadávanie nájde text článku a znesie zvláštne znaky', async () => {
  cache.clear();
  const c = new Client();
  assert.match((await c.get('/hladaj?q=telef')).text, /testovaci-clanok/);
  for (const q of ['+-*"()', '%', '@', '<script>alert(1)</script>']) {
    const res = await c.get('/hladaj?q=' + encodeURIComponent(q));
    assert.equal(res.status, 200, q);
    assert.doesNotMatch(res.text, /<script>alert/);
  }
});

test('autosave uloží aj tagy, kategórie a rubriky', async () => {
  const [tagId] = await db('tags').insert({ name: 'Android', slug: 'android' });
  const [catId] = await db('categories').insert({ name: 'Mobily', slug: 'mobily', path: 'mobily' });
  await editor.get(`/admin/articles/${articleId}/edit`);
  const res = await editor.post(`/admin/articles/${articleId}/autosave`, {
    form: articleForm({ tag_ids: String(tagId), category_ids: String(catId) }),
  });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(await db('article_tags').where('article_id', articleId).pluck('tag_id'), [
    tagId,
  ]);
  assert.deepEqual(
    await db('article_categories').where('article_id', articleId).pluck('category_id'),
    [catId]
  );
});

test('chyba vo formulári článku vráti editor s textom, nie 500', async () => {
  const res = await editor.post(`/admin/articles/${articleId}`, {
    form: articleForm({ title: '', seo_title: 'rozpisany titulok' }),
  });
  assert.equal(res.status, 400);
  assert.match(res.text, /rozpisany titulok/);
});

test('po zmene adresy článku stará presmeruje', async () => {
  await editor.post(`/admin/articles/${articleId}`, { form: articleForm({ slug: 'nova-adresa' }) });
  const res = await new Client().get('/clanok/testovaci-clanok');
  assert.equal(res.status, 301);
  assert.match(res.location, /\/clanok\/nova-adresa$/);
  await editor.post(`/admin/articles/${articleId}`, { form: articleForm() });
  assert.equal((await new Client().get('/clanok/testovaci-clanok')).status, 200);
});

test('koncept vidí redakcia, návštevník nie', async () => {
  await h.createArticle(adminId, { slug: 'koncept', status: 'draft', published_at: null });
  assert.equal((await new Client().get('/clanok/koncept')).status, 404);
  assert.equal((await reader.get('/clanok/koncept?preview=1')).status, 404);
  const res = await editor.get('/clanok/koncept?preview=1');
  assert.equal(res.status, 200);
  assert.match(res.text, /noindex/);
});

test('naplánovaný článok sa publikuje v čase, ktorý redaktor zadal', async () => {
  const id = await h.createArticle(adminId, { slug: 'plan', status: 'draft', published_at: null });
  await editor.post(`/admin/articles/${id}`, {
    form: articleForm({ slug: 'plan', status: 'scheduled', scheduled_at: '2099-07-01T12:00' }),
  });
  const row = await db('articles').where('id', id).first();
  assert.equal(row.scheduled_at.toISOString(), '2099-07-01T10:00:00.000Z'); // SELČ = UTC+2
  await db('articles')
    .where('id', id)
    .update({ scheduled_at: new Date(Date.now() - 1000) });
  await scheduledPublish();
  assert.equal((await db('articles').where('id', id).first()).status, 'published');
});

test('komentáre: vypnuté pri článku, zmazanie nechá odpovede', async () => {
  const closed = await h.createArticle(adminId, { slug: 'bez-komentarov', allow_comments: false });
  const post = (c, json) => c.post('/api/comments', { json });
  assert.equal((await post(reader, { article_id: closed, content: 'Ahoj všetci' })).status, 403);
  assert.equal((await post(new Client(), { article_id: articleId, content: 'x' })).status, 403);

  const parent = (await post(reader, { article_id: articleId, content: 'Prvý komentár' })).json();
  const reply = await post(other, {
    article_id: articleId,
    content: 'Odpoveď od iného',
    parent_id: parent.comment.id,
  });
  assert.equal(reply.status, 201);
  const notMine = await other.request('DELETE', '/api/comments/' + parent.comment.id, { json: {} });
  assert.equal(notMine.status, 403);
  await reader.request('DELETE', '/api/comments/' + parent.comment.id, { json: {} });

  const list = await new Client().get('/api/comments/' + articleId);
  assert.match(list.text, /Odpoveď od iného/);
  assert.doesNotMatch(list.text, /Prvý komentár/);
});

test('avatar: SVG ani premenovaný súbor neprejde, obrázok áno', async () => {
  await reader.get('/profil');
  const upload = async (bytes, type, name) => {
    const body = new FormData();
    body.append('avatar', new Blob([bytes], { type }), name);
    const res = await reader.post('/profil/avatar', {
      body,
      headers: { 'x-csrf-token': reader.csrf },
    });
    await reader.get('/profil');
    return res;
  };
  const avatar = async () =>
    (await db('users').where('nickname', 'citatel').first()).avatar_media_id;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  await upload(svg, 'image/svg+xml', 'a.svg');
  await upload(svg, 'image/png', 'a.png');
  assert.equal(await avatar(), null);
  const png = await require('sharp')({
    create: { width: 40, height: 40, channels: 3, background: 'red' },
  })
    .png()
    .toBuffer();
  await upload(png, 'image/png', 'a.png');
  assert.ok(await avatar());
});

test('banner: opakované kliky z jednej IP sa nepočítajú, štatistiky nie sú verejné', async () => {
  const [position] = await db('banner_positions').select('*').limit(1);
  assert.ok(position);
  const [bannerId] = await db('banners').insert({ name: 'Test', status: 'active', type: 'image' });
  const c = new Client();
  await c.get('/');
  for (let i = 0; i < 20; i++) {
    await c.post('/api/pulse', { json: { banner_id: bannerId, event_type: 'click' } });
    await c.post('/api/banners/track', { json: { banner_id: bannerId, event_type: 'click' } });
  }
  const { c: clicks } = await db('banner_events')
    .where('banner_id', bannerId)
    .count({ c: '*' })
    .first();
  assert.equal(Number(clicks), 1);
  for (const url of [
    '/api/banners/stats/' + bannerId,
    '/api/banners/stats-summary',
    '/api/banners/list',
  ]) {
    assert.ok([401, 403].includes((await reader.get(url)).status), url);
  }
});

test('API má limit požiadaviek', async () => {
  const c = new Client();
  let last;
  for (let i = 0; i < 101; i++) last = await c.get('/api/rankings');
  assert.equal(last.status, 429);
});

test('newsletter bez e-mailovej služby prihlási rovno', async () => {
  const c = new Client();
  await c.get('/');
  const res = await c.post('/api/newsletter/subscribe', { json: { email: 'Priamy@Example.com' } });
  assert.equal(res.status, 200, res.text);
  assert.ok(
    (await db('newsletter_subscribers').where('email', 'priamy@example.com').first()).is_active
  );
});

test('newsletter: potvrdenie, kampaň a odhlásenie', async () => {
  const c = new Client();
  await c.get('/');
  const email = 'odber@example.com';
  const confirm = await h.withMail(() => c.post('/api/newsletter/subscribe', { json: { email } }));
  const row = () => db('newsletter_subscribers').where('email', email).first();
  assert.equal(Boolean((await row()).is_active), false);
  const path = confirm[0].textContent.match(/https:\/\/web\.test(\/newsletter\/potvrdit\/\w+)/)[1];
  await c.get(path);
  assert.equal(Boolean((await row()).is_active), false, 'samotné otvorenie odkazu nič nemení');
  await c.post(path, { form: {} });
  assert.equal(Boolean((await row()).is_active), true);

  await admin.get('/admin/newsletter/campaigns/new');
  const mails = await h.withMail(async () => {
    const created = await admin.post('/admin/newsletter/campaigns', {
      form: { subject: 'Novinky', intro: 'Ahoj <b>svet</b>', article_ids: String(articleId) },
    });
    assert.equal(created.status, 302, created.text.slice(0, 300));
    const base = created.location.split('?')[0];
    await admin.post(base + '/send', { form: {} });
    await admin.post(base + '/send', { form: {} }); // dvojklik
    await sender.processQueue();
    await sender.processQueue();
  });
  assert.deepEqual(mails.map((m) => m.to[0].email).sort(), [email, 'priamy@example.com']);
  const mail = mails.find((m) => m.to[0].email === email);
  assert.match(mail.htmlContent, /Ahoj &lt;b&gt;svet/);
  assert.match(mail.htmlContent, /\/clanok\/testovaci-clanok/);

  // Odhlásenie jedným klikom posiela poštová služba — bez cookies a CSRF tokenu
  const off = mail.headers['List-Unsubscribe'].match(/web\.test([^>]+)/)[1];
  const res = await new Client().post(off, { form: { 'List-Unsubscribe': 'One-Click' } });
  assert.equal(res.status, 200);
  assert.equal(Boolean((await row()).is_active), false);
});

test('kampaň sa pri výpadku služby pozastaví a dokončí neskôr', async () => {
  const [id] = await db('newsletter_campaigns').insert({
    subject: 'Výpadok',
    article_ids: '[]',
    created_by: adminId,
  });
  await sender.queueCampaign(id);
  const status = async () => (await db('newsletter_campaigns').where('id', id).first()).status;
  h.external.respond = () => ({ status: 503, body: { message: 'down' } });
  await h.withMail(() => sender.processQueue());
  h.external.respond = () => ({ status: 200, body: {} });
  assert.equal(await status(), 'sending');
  const mails = await h.withMail(async () => {
    await sender.processQueue();
    await sender.processQueue();
  });
  assert.equal(mails.length, 1);
  assert.equal(await status(), 'sent');
});

test('Turnstile: bez platného tokenu formulár neprejde', async () => {
  const c = new Client();
  await c.get('/');
  const { turnstile } = h.config;
  turnstile.siteKey = turnstile.secretKey = 'k';
  try {
    const json = { email: 'robot@example.com' };
    assert.equal((await c.post('/api/newsletter/subscribe', { json })).status, 400);
    h.external.respond = () => ({ body: { success: true } });
    json['cf-turnstile-response'] = 'token';
    assert.equal((await c.post('/api/newsletter/subscribe', { json })).status, 200);
  } finally {
    turnstile.siteKey = turnstile.secretKey = '';
    h.external.respond = () => ({ body: {} });
  }
});

test('cena z feedu sa ukáže v bloku Kde kúpiť, stará nie', async () => {
  const ean = '8806095012345';
  const [feedId] = await db('affiliate_feeds').insert({
    shop_name: 'Obchod',
    feed_url: 'https://o.sk/f',
  });
  await db('affiliate_offers').insert({
    feed_id: feedId,
    ean,
    price: 899.5,
    currency: 'EUR',
    url: 'https://o.sk/p',
    product_name: 'P',
    updated_at: new Date(),
  });
  cache.clear();
  const blocks = [{ type: 'rvx_buy', items: [{ shop: '', price: '1 €', url: '', ean }] }];
  const [block] = await feeds.applyOffersToBlocks(blocks);
  assert.match(block.items[0].price, /899,50/);
  assert.equal(block.items[0].url, 'https://o.sk/p');
  await db('affiliate_offers').update({ updated_at: new Date(Date.now() - 5 * 86_400_000) });
  cache.clear();
  assert.equal((await feeds.applyOffersToBlocks(blocks))[0].items[0].price, '1 €');
});

test('návštevy: 404 sa nepočíta, dni sa zosumarizujú raz', async () => {
  await db('page_visits').del();
  const c = new Client();
  await c.get('/clanok/testovaci-clanok');
  await c.get('/neexistuje');
  await new Promise((r) => setTimeout(r, 100));
  const visits = await db('page_visits');
  assert.deepEqual(
    visits.map((v) => [v.path, v.article_id]),
    [['/clanok/testovaci-clanok', articleId]]
  );

  const tomorrow = new Date(Date.now() + 86_400_000);
  await statsAggregation(tomorrow);
  await statsAggregation(tomorrow);
  const daily = await db('page_visits_daily').where('path', '/clanok/testovaci-clanok');
  assert.equal(daily.length, 1);
  assert.equal(Number(daily[0].views), 1);
});

test('nastavenie sa dá vypnúť aj prejaví na webe', async () => {
  await admin.get('/admin/settings');
  const res = await admin.post('/admin/settings', {
    form: { s_site_title: 'Iný názov', s_accent_color: '#ff0000' },
  });
  assert.equal(res.status, 302);
  assert.ok((await new Client().get('/')).text.includes('Iný názov'));
  assert.ok(
    (await admin.post('/admin/settings', { form: { s_accent_color: 'red;}' } })).location.includes(
      'err='
    )
  );
});

test('Google: PageSpeed sa uloží, výpadok nezmaže posledné čísla', async () => {
  h.external.respond = () => ({
    body: { lighthouseResult: { categories: { performance: { score: 0.8 } }, audits: {} } },
  });
  await google.refresh();
  h.external.respond = () => ({ status: 500, body: {} });
  await google.refresh();
  h.external.respond = () => ({ body: {} });
  const row = await db('integration_cache').where('key', 'pagespeed').first();
  assert.equal(row.payload.score, 80);
  assert.ok(row.error);
  assert.equal((await admin.get('/admin/stats')).status, 200);
});

test('AI pomocník: bez kľúča vypnutý, s kľúčom vráti len existujúce tagy', async () => {
  const text = 'Dlhší odsek o telefóne a jeho batérii. '.repeat(10);
  const form = articleForm({
    content_json: JSON.stringify([{ type: 'paragraph', text }]),
  });
  const ask = () => editor.post('/admin/articles/ai-suggest', { form });
  assert.equal((await ask()).status, 404);
  h.config.ai.apiKey = 'test';
  const answer = {
    seo_title: 'T',
    seo_description: 'D',
    excerpt: 'P',
    tags: ['android', 'Vymyslený'],
  };
  const reply = (stop_reason) => () => ({
    body: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'x',
      stop_reason,
      content: [{ type: 'text', text: JSON.stringify(answer) }],
      usage: {},
    },
  });
  try {
    h.external.respond = reply('end_turn');
    const res = await ask();
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(
      res.json().tags.map((t) => t.name),
      ['Android']
    );
    h.external.respond = reply('refusal');
    assert.equal((await ask()).status, 502);
  } finally {
    h.config.ai.apiKey = '';
    h.external.respond = () => ({ body: {} });
  }
});

test('záloha obsahuje celú databázu', async () => {
  const { file } = await runBackup();
  const sql = zlib.gunzipSync(fs.readFileSync(file)).toString();
  assert.match(sql, /koniec zálohy/);
  assert.match(sql, /Testovací článok/);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test('médium použité v banneri sa nedá zmazať', async () => {
  const [mediaId] = await db('media').insert({
    type: 'image',
    original_path: 'originals/x.jpg',
    original_filename: 'x.jpg',
  });
  const [bannerId] = await db('banners').insert({
    name: 'm',
    type: 'image',
    image_media_id: mediaId,
  });
  await admin.post(`/admin/media/${mediaId}/delete`, { form: {} });
  assert.ok(await db('media').where('id', mediaId).first());

  await db('banners').where('id', bannerId).del();
  await admin.post(`/admin/media/${mediaId}/delete`, { form: {} });
  assert.equal(await db('media').where('id', mediaId).first(), undefined);
});

test('adresy pre roboty nezakladajú session', async () => {
  for (const url of ['/health', '/robots.txt', '/sitemap.xml', '/rss']) {
    const res = await fetch(h.baseUrl() + url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('set-cookie'), null, url);
  }
});

test('/recenzie vedie na rubriku', async () => {
  if (!(await db('rubrics').where('slug', 'recenzie').first())) {
    await db('rubrics').insert({ name: 'Recenzie', slug: 'recenzie' });
  }
  const res = await new Client().get('/recenzie');
  assert.equal(res.status, 301);
  assert.equal(res.location, '/rubrika/recenzie');
});

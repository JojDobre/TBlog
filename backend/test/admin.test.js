'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helper');

const { Client, db } = h;
const admin = new Client();
const editor = new Client();
let adminId;

before(async () => {
  await h.start();
  adminId = await h.createUser('admin', 'admin');
  await h.createUser('editor', 'editor');
  await h.createUser('citatel');
  await admin.login('admin');
  await editor.login('editor');
});
after(h.stop);

const names = (text, list) => [...list].sort((a, b) => text.indexOf(a) - text.indexOf(b)).join();

test('rebríček: kritériá, položky, poradie a skóre', async () => {
  const created = await admin.post('/admin/rankings', {
    form: { name: 'Telefóny', slug: 'Môj Slug /x', status: 'active', sort_direction: 'desc' },
  });
  const id = Number(created.location.match(/rankings\/(\d+)/)[1]);
  assert.equal((await db('rankings').where('id', id).first()).slug, 'moj-slug-x');

  const add = async (path, form) =>
    (await admin.post(`/admin/rankings/${id}/${path}`, { form })).json();
  const score = (await add('criteria', { name: 'Displej', field_type: 'score_1_10' })).criterion.id;
  const battery = (await add('criteria', { name: 'Batéria', field_type: 'integer' })).criterion.id;
  const alfa = (
    await add('items', {
      custom_name: 'Alfa',
      [`crit_${score}`]: '8,5',
      [`crit_${battery}`]: '5000',
    })
  ).id;
  const beta = (await add('items', { custom_name: 'Beta', [`crit_${score}`]: '9' })).id;
  const gama = (await add('items', { custom_name: 'Gama', [`crit_${battery}`]: '0' })).id;
  assert.match((await add('items', { custom_name: 'X', override_score: '55' })).error, /0–10/);

  const order = async (url) => names((await admin.get(url)).text, ['Alfa', 'Beta', 'Gama']);
  assert.equal(await order(`/admin/rankings/${id}/edit`), 'Beta,Alfa,Gama');
  assert.equal(await order('/rebricky/moj-slug-x/tabulka'), 'Beta,Alfa,Gama');
  const zero = await db('ranking_item_values').where('ranking_item_id', gama).first();
  assert.equal(Number(zero.value_decimal), 0);
  assert.notEqual(zero.value_decimal, null);

  const reorder = (path, ids) =>
    admin.post(`/admin/rankings/${id}/${path}/reorder`, { json: { order: ids } });
  assert.equal((await reorder('criteria', [battery, score])).status, 200);
  assert.equal((await db('ranking_criteria').where('id', battery).first()).display_order, 0);
  assert.equal((await reorder('items', [gama, alfa, beta])).status, 200);
  assert.equal(await order(`/admin/rankings/${id}/edit`), 'Gama,Alfa,Beta');
  assert.equal(await order('/rebricky/moj-slug-x/tabulka'), 'Gama,Alfa,Beta');
});

test('rebríček: možnosti patria len vlastnému kritériu, koncept sa nezobrazí', async () => {
  const [a] = await db('rankings').insert({ name: 'A', slug: 'a' });
  const [b] = await db('rankings').insert({ name: 'B', slug: 'b' });
  const [criterion] = await db('ranking_criteria').insert({
    ranking_id: a,
    name: 'Porty',
    field_type: 'info_group',
  });
  const add = (ranking, form) =>
    admin.post(`/admin/rankings/${ranking}/criteria/${criterion}/options`, { form });
  assert.equal((await add(b, { label: 'USB' })).status, 404);
  assert.equal((await add(a, { label: 'USB', icon_media_id: '999' })).status, 400);
  assert.equal((await add(a, { label: 'USB', parent_id: '999' })).status, 400);
  assert.equal((await add(a, { label: 'USB' })).status, 200);

  const articleId = await h.createArticle(adminId, {
    title: 'Tajný koncept',
    slug: 'tajny',
    status: 'draft',
    published_at: null,
  });
  await db('ranking_items').insert({ ranking_id: a, article_id: articleId });
  assert.doesNotMatch((await new Client().get('/rebricky/a')).text, /Tajný koncept/);
  await db('articles')
    .where('id', articleId)
    .update({ status: 'published', published_at: new Date() });
  assert.match((await new Client().get('/rebricky/a')).text, /Tajný koncept/);
});

test('používatelia: autora článkov nezmaže, neexistujúci účet nespadne', async () => {
  const authorId = await h.createUser('autor', 'editor');
  const articleId = await h.createArticle(authorId, { slug: 'autorov' });
  const refused = await admin.post(`/admin/users/${authorId}/delete`, { form: {} });
  assert.match(decodeURIComponent(refused.location), /autorom článkov/);
  assert.ok(await db('users').where('id', authorId).first());

  await db('articles').where('id', articleId).del();
  await admin.post(`/admin/users/${authorId}/delete`, { form: {} });
  assert.equal(await db('users').where('id', authorId).first(), undefined);

  for (const action of ['role', 'ban', 'unban', 'reset-password', 'disable-2fa', 'delete']) {
    const res = await admin.post(`/admin/users/999999/${action}`, { form: { role: 'editor' } });
    assert.match(decodeURIComponent(res.location), /nenájdený/, action);
  }
});

test('admin vytvorí účet, redaktor nie', async () => {
  const form = { nickname: 'novy_editor', email: 'novy@example.com', role: 'editor', password: '' };
  const create = (fields) => admin.post('/admin/users', { form: { ...form, ...fields } });
  const find = (nickname) => db('users').where({ nickname }).first();

  assert.equal((await editor.get('/admin/users/new')).status, 403);
  assert.equal((await editor.post('/admin/users', { form })).status, 403);
  assert.equal((await admin.get('/admin/users/new')).status, 200);

  for (const [bad, message] of [
    [{ nickname: 'a b' }, /len písmená/],
    [{ nickname: 'Citatel' }, /obsadený/],
    [{ email: 'zle' }, /Neplatný email/],
    [{ email: 'citatel@example.com' }, /registrovaný/],
    [{ role: 'boss' }, /Vyber rolu/],
    [{ password: 'kratke' }, /aspoň 12/],
  ]) {
    const res = await create(bad);
    assert.equal(res.status, 400);
    assert.match(res.text, message);
  }
  assert.equal(await find('novy_editor'), undefined);

  // Vygenerované heslo sa ukáže raz a funguje
  const created = await create();
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const password = created.text.match(/<code[^>]*>([^<]+)<\/code>/)[1];
  assert.equal((await find('novy_editor')).role, 'editor');
  const client = new Client();
  assert.equal((await client.login('novy_editor', password)).status, 302);
  assert.equal((await client.get('/admin/articles')).status, 200);
  assert.doesNotMatch(
    (await admin.get(`/admin/users/${(await find('novy_editor')).id}`)).text,
    /Nové heslo \(/
  );

  // Vlastné heslo sa nikde nevypíše
  const manual = await create({
    nickname: 'novy_citatel',
    email: 'novy2@example.com',
    role: 'reader',
    password: 'Moje heslo 123',
  });
  assert.equal(manual.status, 302);
  assert.doesNotMatch(manual.location, /heslo/i);
  assert.equal((await new Client().login('novy_citatel', 'Moje heslo 123')).status, 302);
});

test('odpoveď na kontakt nevloží text pod menom používateľa', async () => {
  const [id] = await db('contact_messages').insert({
    name: 'Podvodník',
    email: 'citatel@example.com',
    subject: '',
    message: 'Toto som nenapísal',
  });
  await admin.post(`/admin/messages/${id}/reply`, { form: { reply: 'Ahoj' } });
  const reader = await db('users').where('nickname', 'citatel').first();
  assert.equal(await db('messages').where('sender_id', reader.id).first(), undefined);
  assert.match((await db('messages').where('sender_id', adminId).first()).content, /Ahoj$/);

  await db('contact_messages').where('id', id).update({ email: 'cudzi@example.com' });
  const failed = await admin.post(`/admin/messages/${id}/reply`, { form: { reply: 'Ahoj' } });
  assert.match((await admin.get(failed.location)).text, /nie je registrovaný/);
});

test('redaktor nevidí ani neotvorí časti len pre admina', async () => {
  const menu = (await editor.get('/admin/dashboard')).text;
  for (const path of ['users', 'newsletter', 'banners', 'feeds', 'navigation', 'settings']) {
    assert.doesNotMatch(menu, new RegExp(`href="/admin/${path}"`), path);
    assert.equal((await editor.get(`/admin/${path}`)).status, 403, path);
  }
  assert.equal((await editor.get('/admin/messages/broadcast')).status, 403);
  assert.equal((await editor.get('/admin/articles')).status, 200);
});

test('stránka sa v menu objaví hneď a neprepíše adresu webu', async () => {
  const form = {
    title: 'Moja stránka',
    template: 'default',
    status: 'published',
    show_in_header: '1',
    content_json: '[]',
  };
  await new Client().get('/');
  const res = await admin.post('/admin/pages', { form });
  assert.match((await new Client().get('/')).text, /href="\/moja-stranka"/);
  await admin.post(res.location.replace('/edit?created=1', '/delete'), { form: {} });
  assert.doesNotMatch((await new Client().get('/')).text, /href="\/moja-stranka"/);

  for (const bad of [{ slug: 'rebricky' }, { title: 'Login' }, { title: '!!!' }]) {
    assert.equal((await admin.post('/admin/pages', { form: { ...form, ...bad } })).status, 400);
  }
});

test('chybná navigácia a nastavenia nezhodia web', async () => {
  await admin.post('/admin/navigation', {
    form: {
      nav_links: JSON.stringify([
        null,
        5,
        { label: 'Zlý', href: 'javascript:alert(1)' },
        { label: 'Dobrý', href: '/tagy' },
      ]),
      footer_sections: JSON.stringify([null, { title: 'S', links: 'x' }]),
    },
  });
  const home = await new Client().get('/');
  assert.equal(home.status, 200);
  assert.match(home.text, /Dobrý/);
  assert.doesNotMatch(home.text, /Zlý/);

  await admin.post('/admin/settings', {
    form: { s_articles_per_page: 'abc', s_theme_default: '"><script>' },
  });
  const rows = await db('settings').whereIn('key', ['articles_per_page', 'theme_default']);
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.key, r.value])), {
    articles_per_page: null,
    theme_default: 'dark',
  });
});

test('banner: neexistujúci obrázok a obrátené dátumy hlásia chybu', async () => {
  const form = { name: 'B', type: 'image', status: 'active', image_media_id: '999' };
  assert.equal((await admin.post('/admin/banners/create', { form })).status, 400);
  const dates = {
    ...form,
    type: 'custom',
    custom_code: '<b>x</b>',
    starts_at: '2030-02-01T10:00',
    ends_at: '2030-01-01T10:00',
  };
  assert.equal((await admin.post('/admin/banners/create', { form: dates })).status, 400);
  const ok = { ...dates, ends_at: '2030-03-01T10:00' };
  assert.equal((await admin.post('/admin/banners/create', { form: ok })).status, 302);
  const banner = await db('banners').where('name', 'B').first();
  assert.equal(new Date(banner.starts_at).getTime(), new Date('2030-02-01T10:00').getTime());
});

test('šablóna: neplatné údaje odmietne, veľkú uloží', async () => {
  const save = (json) => admin.post('/admin/templates/api/save-from-editor', { json });
  assert.equal((await save({ name: 'T' })).status, 200); // bez blokov = prázdna
  assert.equal((await save({ name: 'T', blocks_json: '{}' })).status, 400);
  assert.equal((await save({ name: 'x'.repeat(121), blocks_json: '[]' })).status, 400);
  const blocks = JSON.stringify([{ type: 'paragraph', text: 'x'.repeat(100_000) }]);
  assert.equal((await save({ name: 'Veľká', blocks_json: blocks })).status, 200);
});

test('médiá: hľadanie znesie zvláštne znaky, logo sa nedá zmazať', async () => {
  const [id] = await db('media').insert({
    type: 'image',
    original_path: 'originals/logo.png',
    original_filename: 'logo (1)+.png',
  });
  for (const q of ['(1)+', '"', '+-*', '100%', '\\']) {
    const res = await admin.get('/admin/media?q=' + encodeURIComponent(q));
    assert.equal(res.status, 200, q);
    assert.equal(/logo \(1\)/.test(res.text), q === '(1)+', q);
  }
  await db('settings')
    .where('key', 'site_logo_media_id')
    .update({ value: String(id) });
  await admin.post(`/admin/media/${id}/delete`, { form: {} });
  assert.ok(await db('media').where('id', id).first());
});

test('článok v koši autosave neobnoví a zoznamy v texte zostanú vnorené', async () => {
  const id = await h.createArticle(adminId, {
    slug: 'kos',
    status: 'trash',
    deleted_at: new Date(),
  });
  const form = {
    title: 'Kôš',
    slug: 'kos',
    type: 'article',
    status: 'draft',
    default_related_strategy: 'both',
    content_json: JSON.stringify([
      {
        type: 'paragraph',
        format: 'html',
        text: '<ol><li data-list="bullet">a</li><li data-list="bullet" class="ql-indent-1 zle">b</li></ol>',
      },
    ]),
  };
  assert.equal((await admin.post(`/admin/articles/${id}/autosave`, { form })).status, 409);
  assert.equal((await db('articles').where('id', id).first()).status, 'trash');

  await admin.post(`/admin/articles/${id}`, { form });
  const saved = await db('articles').where('id', id).first();
  assert.equal(saved.deleted_at, null);
  assert.match(JSON.stringify(saved.content), /ql-indent-1\\*"/);
});

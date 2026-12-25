'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helper');
const totp = require('../src/utils/totp');

const { Client, db, PASSWORD } = h;

before(async () => {
  await h.start();
  for (const [name, role] of [
    ['admin', 'admin'],
    ['editor', 'editor'],
    ['citatel', 'reader'],
    ['druhy', 'reader'],
    ['mailovy', 'reader'],
    ['dvojfaktor', 'editor'],
  ]) {
    await h.createUser(name, role);
  }
});
after(h.stop);

test('prihlásenie, nesprávne heslo a presmerovanie', async () => {
  const c = new Client();
  assert.equal((await c.login('citatel', 'zle')).status, 401);
  await c.get('/login?next=/%5Cevil.sk');
  const res = await c.post('/login', {
    form: { nickname: 'citatel', password: PASSWORD, next: '/\\evil.sk' },
  });
  assert.equal(res.location, '/');
});

test('formulár bez CSRF tokenu neprejde', async () => {
  const c = new Client();
  await c.get('/login');
  const res = await c.post('/login', {
    form: { nickname: 'citatel', password: PASSWORD, _csrf: 'x' },
  });
  assert.equal(res.status, 403);
});

test('po 5 neúspešných pokusoch je IP zablokovaná', async () => {
  const c = new Client();
  for (let i = 0; i < 5; i++) assert.equal((await c.login('nikto', 'zle')).status, 401);
  assert.equal((await c.login('citatel')).status, 429);
});

test('registrácia prihlási čitateľa', async () => {
  const c = new Client();
  await c.get('/register');
  const form = {
    nickname: 'novacik',
    email: 'novacik@example.com',
    password: PASSWORD,
    password2: PASSWORD,
    custom_question: 'Prvá škola?',
    answer: 'lesná',
    gdpr: 'on',
  };
  assert.equal((await c.post('/register', { form })).status, 302);
  assert.equal((await c.get('/profil')).status, 200);
  assert.equal((await db('users').where('nickname', 'novacik').first()).role, 'reader');
});

test('bezpečnostná otázka obnoví len čitateľa, nie redakciu', async () => {
  for (const nickname of ['admin', 'editor']) {
    const c = new Client();
    await c.get('/forgot');
    assert.equal((await c.post('/forgot', { form: { nickname } })).status, 401, nickname);
  }
  const c = new Client();
  await c.get('/forgot');
  assert.equal((await c.post('/forgot', { form: { nickname: 'druhy' } })).status, 200);
  const password = 'Uplne-nove-heslo-1';
  const wrong = await c.post('/forgot', {
    form: { answer: 'azor', password, password2: password },
  });
  assert.equal(wrong.status, 400);
  const ok = await c.post('/forgot', { form: { answer: 'Rex', password, password2: password } });
  assert.equal(ok.status, 200);
  assert.equal((await new Client().login('druhy', password)).status, 302);
});

test('zmena hesla odhlási ostatné zariadenia', async () => {
  const here = new Client();
  const elsewhere = new Client();
  await here.login('citatel');
  await elsewhere.login('citatel');
  await here.get('/profil');
  const password = 'Ine-dlhe-heslo-99';
  await here.post('/profil/password', {
    form: { current_password: PASSWORD, new_password: password, new_password2: password },
  });
  assert.equal((await here.get('/profil')).status, 200);
  assert.equal((await elsewhere.get('/profil')).status, 302);
});

test('reset e-mailom: jednorazový odkaz, rovnaká odpoveď pre neznámy účet', async () => {
  const c = new Client();
  let known;
  let unknown;
  const mails = await h.withMail(async () => {
    await c.get('/forgot');
    known = await c.post('/forgot', { form: { nickname: 'mailovy' } });
    unknown = await c.post('/forgot', { form: { nickname: 'neexistuje' } });
    await new Promise((r) => setTimeout(r, 200));
  });
  const strip = (s) => s.replace(/value="[^"]*"|content="[^"]*"|nonce="[^"]*"/g, '');
  assert.equal(strip(known.text), strip(unknown.text));
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to[0].email, 'mailovy@example.com');
  const [, token] = mails[0].textContent.match(/https:\/\/web\.test\/reset-hesla\/(\S+)/);

  assert.equal((await c.get('/reset-hesla/' + token)).status, 200);
  const password = 'Heslo-z-mailu-77';
  const form = { password, password2: password };
  assert.equal((await c.post('/reset-hesla/' + token, { form })).status, 200);
  assert.equal((await c.post('/reset-hesla/' + token, { form })).status, 410);
  assert.equal((await new Client().login('mailovy', password)).status, 302);
});

test('2FA: zapnutie, prihlásenie kódom aj záložným kódom', async () => {
  const c = new Client();
  await c.login('dvojfaktor');
  const setup = await c.get('/profil/2fa');
  const secret = setup.text.replace(/\s/g, '').match(/[A-Z2-7]{32}/)[0];
  const step = () => Math.floor(Date.now() / 30_000);
  const enabled = await c.post('/profil/2fa/zapnut', {
    form: { current_password: PASSWORD, code: totp.codeForStep(secret, step()) },
  });
  assert.equal(enabled.status, 200);

  const login = async (code) => {
    const x = new Client();
    const first = await x.login('dvojfaktor');
    assert.match(first.location, /\/login\/2fa/);
    assert.equal((await x.get('/admin/dashboard')).status, 302);
    await x.get('/login/2fa');
    const res = await x.post('/login/2fa', { form: { code } });
    return { res, x };
  };
  assert.equal((await login('000000')).res.status, 401);
  const ok = await login(totp.codeForStep(secret, step() + 1));
  assert.equal(ok.res.status, 302);
  assert.equal((await ok.x.get('/admin/dashboard')).status, 200);

  const user = await db('users').where('nickname', 'dvojfaktor').first();
  const [backup] = await totp.regenerateRecoveryCodes(user.id);
  assert.equal((await login(backup)).res.status, 302);
  assert.equal((await login(backup)).res.status, 401);
});

test('editor nemá prístup k správe používateľov', async () => {
  const c = new Client();
  await c.login('editor');
  for (const url of [
    '/admin/users',
    '/admin/settings',
    '/admin/feeds',
    '/admin/newsletter/campaigns',
  ]) {
    assert.equal((await c.get(url)).status, 403, url);
  }
});

test('admin reset hesla neposiela heslo v adrese', async () => {
  const c = new Client();
  await c.login('admin');
  const id = await h.createUser('zabudlivy');
  await c.get('/admin/users/' + id);
  const res = await c.post(`/admin/users/${id}/reset-password`, { form: {} });
  assert.doesNotMatch(res.location || '', /pass|heslo=/i);
  assert.equal((await new Client().login('zabudlivy')).status, 401);
});

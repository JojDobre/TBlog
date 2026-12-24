/**
 * Spoločný základ testov: čistá databáza <DB_NAME>_test, server na náhodnom
 * porte, HTTP klient s cookies a falošné externé služby.
 */

'use strict';

process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = '1'; // každý klient má vlastnú IP → vlastný rate limit
process.env.BASE_URL = 'https://web.test';
process.env.PAGESPEED_API_KEY = 'test';
process.env.GOOGLE_SERVICE_ACCOUNT_FILE = '';
for (const key of [
  'BREVO_API_KEY',
  'RESEND_API_KEY',
  'MAIL_FROM',
  'TURNSTILE_SITE_KEY',
  'TURNSTILE_SECRET_KEY',
  'SENTRY_DSN',
  'ANTHROPIC_API_KEY',
]) {
  process.env[key] = '';
}

const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const config = require('../../config');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tblog-test-'));
config.security.bcryptCost = 4;
config.paths.uploads = config.uploads.rootDir = path.join(tmp, 'uploads');
config.backup.dir = path.join(tmp, 'backups');
fs.mkdirSync(config.paths.uploads);

const db = require('../src/db');

const PASSWORD = 'Heslo-test-1234';
let server;
let origin;
let nextIp = 1;

// ---------------------------------------------------------------------------
// Externé služby — testy nikdy nevolajú internet
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
const external = { calls: [], respond: () => ({ status: 200, body: {} }) };

globalThis.fetch = async (url, options = {}) => {
  if (String(url).startsWith(origin)) return realFetch(url, options);
  external.calls.push({ url: String(url), options });
  const { status = 200, body = {} } = external.respond(String(url), options);
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
};

// ---------------------------------------------------------------------------
// HTTP klient
// ---------------------------------------------------------------------------

class Client {
  constructor() {
    this.cookies = new Map();
    this.ip = `203.0.113.${nextIp++}`;
    this.csrf = '';
  }

  async request(method, url, { form, json, body, headers = {} } = {}) {
    const h = {
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0',
      'x-forwarded-for': this.ip,
      cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
      ...headers,
    };
    if (form) body = new URLSearchParams({ _csrf: this.csrf, ...form });
    if (json) {
      h['content-type'] = 'application/json';
      h['x-csrf-token'] = this.csrf;
      body = JSON.stringify(json);
    }
    const res = await fetch(origin + url, { method, headers: h, body, redirect: 'manual' });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    const token = text.match(/name="(?:_csrf|csrf-token)"[^>]*(?:value|content)="([^"]+)"/);
    if (token) this.csrf = token[1];
    return {
      status: res.status,
      location: res.headers.get('location'),
      headers: res.headers,
      text,
      json: () => JSON.parse(text),
    };
  }

  get(url, options) {
    return this.request('GET', url, options);
  }

  post(url, options) {
    return this.request('POST', url, options);
  }

  async login(nickname, password = PASSWORD) {
    await this.get('/login');
    const res = await this.post('/login', { form: { nickname, password } });
    if (res.status === 302) await this.get('/');
    return res;
  }
}

// ---------------------------------------------------------------------------
// Príprava
// ---------------------------------------------------------------------------

async function start() {
  const { database } = db.client.connectionSettings;
  if (!database.endsWith('_test')) throw new Error('Testy smú bežať len nad databázou *_test.');

  await db.raw('SET FOREIGN_KEY_CHECKS=0');
  const [tables] = await db.raw('SHOW FULL TABLES WHERE Table_type = "BASE TABLE"');
  for (const row of tables) await db.raw('DROP TABLE ??', [Object.values(row)[0]]);
  await db.raw('SET FOREIGN_KEY_CHECKS=1');
  await db.migrate.latest();

  const app = require('../src/app')();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await db.destroy();
  fs.rmSync(tmp, { recursive: true, force: true });
}

async function createUser(nickname, role = 'reader') {
  const [id] = await db('users').insert({
    role,
    nickname,
    email: `${nickname}@example.com`,
    password_hash: await bcrypt.hash(PASSWORD, 4),
    gdpr_accepted_at: new Date(),
  });
  await db('user_security_answers').insert({
    user_id: id,
    custom_question: 'Meno prvého psa?',
    answer_hash: await bcrypt.hash('rex', 4),
  });
  return id;
}

async function createArticle(authorId, fields = {}) {
  const [id] = await db('articles').insert({
    title: 'Testovací článok',
    slug: 'testovaci-clanok',
    author_id: authorId,
    status: 'published',
    published_at: new Date(Date.now() - 60_000),
    allow_comments: true,
    search_text: '',
    ...fields,
    content: JSON.stringify(fields.content || []),
  });
  return id;
}

/** Zapne odosielanie e-mailov na čas `fn`; vráti zachytené správy. */
async function withMail(fn) {
  config.mail.brevoApiKey = 'test';
  config.mail.from = 'web@web.test';
  external.calls.length = 0;
  try {
    await fn();
    return external.calls
      .filter((c) => c.url.includes('brevo'))
      .map((c) => JSON.parse(c.options.body));
  } finally {
    config.mail.brevoApiKey = '';
    config.mail.from = '';
  }
}

module.exports = {
  baseUrl: () => origin,
  Client,
  PASSWORD,
  config,
  createArticle,
  createUser,
  db,
  external,
  start,
  stop,
  tmp,
  withMail,
};

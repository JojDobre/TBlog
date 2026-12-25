'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('stream');

const { db } = require('./helper');
const { safeNextUrl, safeExternalUrl } = require('../src/utils/url');
const { sanitizeSvg } = require('../src/utils/sanitize-svg');
const { normalizeEan } = require('../src/utils/ean');
const totp = require('../src/utils/totp');
const feeds = require('../src/integrations/affiliate-feeds');
const google = require('../src/integrations/google');
const { parseDsn } = require('../src/utils/error-reporter');
const { computeItemScore } = require('../src/utils/ranking-score');
const { collectMediaIds } = require('../src/utils/media-usages');
const { renderPageBlocks } = require('../src/utils/page-renderer');

after(() => db.destroy());

test('návrat po prihlásení nepustí na cudzí web', () => {
  for (const bad of [
    '//evil.sk',
    '/\\evil.sk',
    'https://evil.sk',
    '/\t/evil.sk',
    'javascript:alert(1)',
  ]) {
    assert.equal(safeNextUrl(bad), '/', bad);
  }
  assert.equal(safeNextUrl('/clanok/x?a=1'), '/clanok/x?a=1');
});

test('externý odkaz prijme len http(s)', () => {
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.match(safeExternalUrl('https://obchod.sk/x'), /^https:\/\/obchod\.sk\/x/);
});

test('SVG stratí skripty a udalosti', () => {
  const out = String(
    sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><path d="M0 0"/></svg>'
    )
  );
  assert.doesNotMatch(out, /script|onload|alert/);
  assert.match(out, /<path/);
});

test('EAN', () => {
  assert.equal(normalizeEan(' 8806 0950 12345 '), '8806095012345');
  assert.equal(normalizeEan('abc'), null);
});

test('TOTP kód platí raz a len vo svojom okne', () => {
  // RFC 6238, SHA-1, T = 59 s
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totp.codeForStep(secret, 1), '287082');
  const step = totp.matchStep(secret, '287082', { now: 59_000 });
  assert.equal(step, 1);
  assert.ok(!totp.matchStep(secret, '287082', { now: 59_000, afterStep: 1 }));
  assert.ok(!totp.matchStep(secret, '287082', { now: 200_000 }));
});

test('feed sa číta aj rozdelený na kúsky', async () => {
  const xml =
    '<SHOP><SHOPITEM><PRODUCTNAME>Šálka &amp; tanier</PRODUCTNAME><EAN>8806095012345</EAN>' +
    '<PRICE_VAT>1 299,90</PRICE_VAT><URL><![CDATA[https://obchod.sk/a?b=1&c=2]]></URL></SHOPITEM>' +
    '<SHOPITEM><EAN>8806095012345</EAN><PRICE_VAT>10</PRICE_VAT><URL>javascript:x</URL></SHOPITEM></SHOP>';
  const bytes = Buffer.from(xml);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 7) chunks.push(bytes.subarray(i, i + 7));
  const offers = [];
  for await (const offer of feeds.parseFeed(Readable.from(chunks))) offers.push(offer);
  assert.deepEqual(offers, [
    {
      ean: '8806095012345',
      price: 1299.9,
      currency: 'EUR',
      url: 'https://obchod.sk/a?b=1&c=2',
      product_name: 'Šálka & tanier',
    },
  ]);
});

test('feed nesmie smerovať do vnútornej siete', () => {
  for (const url of [
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://169.254.169.254/x',
    'file:///etc/passwd',
  ]) {
    assert.throws(() => feeds.assertFeedUrl(url), undefined, url);
  }
  assert.equal(feeds.isPublicAddress('::ffff:10.0.0.1'), false);
  assert.equal(feeds.isPublicAddress('::ffff:7f00:1'), false);
  assert.equal(feeds.isPublicAddress('8.8.8.8'), true);
});

test('PageSpeed uprednostní dáta návštevníkov', () => {
  const data = google.parsePageSpeed({
    lighthouseResult: {
      categories: { performance: { score: 0.91 } },
      audits: { 'largest-contentful-paint': { numericValue: 3000 } },
    },
    loadingExperience: { metrics: { CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5 } } },
  });
  assert.equal(data.score, 91);
  assert.equal(data.lcpMs, 3000);
  assert.equal(data.cls, 0.05);
});

test('Sentry DSN', () => {
  assert.ok(parseDsn('https://abc@o1.ingest.sentry.io/42'));
  assert.ok(!parseDsn('nezmysel'));
});

test('skóre rebríčka priemeruje len známky', () => {
  const criteria = [
    { id: 1, field_type: 'score_1_10' },
    { id: 2, field_type: 'score_1_10' },
    { id: 3, field_type: 'decimal', unit: 'mAh' },
  ];
  const values = [
    { criterion_id: 1, value_decimal: '9.0' },
    { criterion_id: 2, value_decimal: '8.0' },
    { criterion_id: 3, value_decimal: '5000' },
  ];
  assert.equal(computeItemScore({ override_score: null }, criteria, values), 8.5);
  assert.equal(computeItemScore({ override_score: '7.1' }, criteria, values), 7.1);
  assert.equal(computeItemScore({}, criteria, []), null);
});

test('médiá sa v obsahu nájdu v každom type bloku', () => {
  const blocks = [
    { type: 'image', media_id: 1 },
    { type: 'gallery', items: [{ media_id: '2' }, { media_id: null }] },
    { type: 'review_banner', bg_media_id: 3, slider_media_ids: [4, 5] },
    { type: 'paragraph', text: 'media_id 9' },
  ];
  assert.deepEqual(collectMediaIds(blocks), [1, 2, 3, 4, 5]);
});

test('kontaktné kanály dostanú správny odkaz', () => {
  const { html } = renderPageBlocks([
    {
      type: 'sp_channels',
      channels: [
        { label: 'E-mail', value: 'a@kukni.tech' },
        { label: 'Telefón', value: '+421 900 123 456' },
        { label: 'Adresa', value: 'Hlavná 1' },
      ],
    },
  ]);
  assert.match(html, /href="mailto:a@kukni\.tech"/);
  assert.match(html, /href="tel:\+421900123456"/);
  assert.equal(html.match(/<a class="sp-channel"/g).length, 2);
});

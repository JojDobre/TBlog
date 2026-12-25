/**
 * Affiliate ceny z XML feedov obchodov (Heureka alebo Google Merchant formát).
 *
 * Feed môže mať stovky MB, preto sa číta po kúskoch a ukladajú sa len produkty,
 * ktorých EAN používame v článkoch alebo rebríčkoch.
 */

'use strict';

const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const db = require('../db');
const log = require('../logger');
const cache = require('../utils/cache');
const { normalizeEan } = require('../utils/ean');

const MAX_BYTES = 1024 * 1024 * 1024;
const MAX_ITEM_CHARS = 512 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

/** Všetky EAN, ktoré sa používajú v článkoch a rebríčkoch. */
async function trackedEans() {
  const eans = new Set();
  const items = await db('ranking_items').whereNotNull('ean').pluck('ean');
  for (const ean of items) eans.add(normalizeEan(ean));

  const articles = await db('articles')
    .whereNot('status', 'trash')
    .where('content', 'like', '%"ean"%')
    .pluck('content');
  for (const raw of articles) {
    const blocks = typeof raw === 'string' ? JSON.parse(raw) : raw;
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (block.type !== 'rvx_buy') continue;
      for (const item of block.items || []) eans.add(normalizeEan(item.ean));
    }
  }
  eans.delete(null);
  return eans;
}

// ---------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(text) {
  const cdata = text.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  if (cdata) return cdata[1].trim();
  return text
    .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (m, hex, dec, name) => {
      if (name) return ENTITIES[name.toLowerCase()];
      const code = hex ? parseInt(hex, 16) : Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .trim();
}

function tag(xml, names) {
  for (const name of names) {
    const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
    if (m) return decodeXml(m[1]);
  }
  return '';
}

/** Jedna položka feedu → ponuka, alebo null ak jej niečo chýba. */
function parseItem(xml) {
  const ean = normalizeEan(tag(xml, ['EAN', 'g:gtin', 'gtin']));
  const priceText = tag(xml, ['PRICE_VAT', 'g:sale_price', 'g:price', 'price']);
  const number = priceText.replace(/\s/g, '').match(/\d+(?:[.,]\d+)?/);
  const price = number ? Number(number[0].replace(',', '.')) : 0;
  const currency = (priceText.match(/\b[A-Z]{3}\b/) || ['EUR'])[0];
  const url = tag(xml, ['URL', 'g:link', 'link']);
  if (!ean || !(price > 0 && price < 1e8) || !/^https?:\/\//i.test(url) || url.length > 1000) {
    return null;
  }
  return {
    ean,
    price,
    currency,
    url,
    product_name: tag(xml, ['PRODUCTNAME', 'PRODUCT', 'g:title', 'title']).slice(0, 255),
  };
}

/** Postupne vracia položky z prúdu XML. */
async function* parseFeed(stream) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error('Feed je príliš veľký.');
    buffer += decoder.decode(chunk, { stream: true });

    let consumed = 0;
    for (const m of buffer.matchAll(/<(SHOPITEM|item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi)) {
      const offer = parseItem(m[0]);
      consumed = m.index + m[0].length;
      if (offer) yield offer;
    }
    buffer = buffer.slice(consumed);
    if (buffer.length > MAX_ITEM_CHARS) buffer = buffer.slice(-MAX_ITEM_CHARS);
  }
}

// ---------------------------------------------------------------------------
// Sťahovanie — len verejné adresy (feed URL zadáva človek)
// ---------------------------------------------------------------------------

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
]) {
  blocked.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 127],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

function isPublicAddress(address) {
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  const ip = mapped ? mapped[1] : address;
  const family = net.isIP(ip);
  if (!family) return false;
  return !blocked.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** DNS lookup, ktorý odmietne vnútornú sieť — platí aj pre presmerovania. */
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) {
      return callback(new Error('Adresa feedu nesmie smerovať do vnútornej siete.'));
    }
    return options.all
      ? callback(null, addresses)
      : callback(null, addresses[0].address, addresses[0].family);
  });
}

function assertFeedUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Neplatná adresa feedu.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Neplatná adresa feedu.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) {
    throw new Error('Adresa feedu nesmie smerovať do vnútornej siete.');
  }
  return url;
}

function download(value, redirects = 0) {
  return new Promise((resolve, reject) => {
    const url = assertFeedUrl(value);
    const client = url.protocol === 'https:' ? https : http;
    const req = client.get(
      url,
      {
        lookup: publicLookup,
        timeout: TIMEOUT_MS,
        headers: { 'User-Agent': 'PriceFeedReader/1.0', 'Accept-Encoding': 'gzip' },
      },
      (res) => {
        const { statusCode, headers } = res;
        if (statusCode >= 300 && statusCode < 400 && headers.location) {
          res.resume();
          if (redirects >= MAX_REDIRECTS) return reject(new Error('Príliš veľa presmerovaní.'));
          return resolve(download(new URL(headers.location, url).href, redirects + 1));
        }
        if (statusCode !== 200) {
          res.resume();
          return reject(new Error(`Server obchodu vrátil HTTP ${statusCode}.`));
        }
        const gzipped = headers['content-encoding'] === 'gzip' || url.pathname.endsWith('.gz');
        if (!gzipped) return resolve(res);
        const gunzip = zlib.createGunzip();
        res.on('error', (err) => gunzip.destroy(err));
        return resolve(res.pipe(gunzip));
      }
    );
    req.on('timeout', () => req.destroy(new Error('Obchod neodpovedá.')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Synchronizácia
// ---------------------------------------------------------------------------

async function syncFeed(feed, eans) {
  const startedAt = new Date();
  try {
    const offers = new Map();
    if (eans.size > 0) {
      for await (const offer of parseFeed(await download(feed.feed_url))) {
        if (!eans.has(offer.ean)) continue;
        const known = offers.get(offer.ean);
        if (!known || offer.price < known.price) offers.set(offer.ean, offer);
      }
    }
    await db.transaction(async (trx) => {
      await trx('affiliate_offers').where('feed_id', feed.id).del();
      if (offers.size > 0) {
        await trx('affiliate_offers').insert(
          [...offers.values()].map((o) => ({ ...o, feed_id: feed.id, updated_at: startedAt }))
        );
      }
      await trx('affiliate_feeds')
        .where('id', feed.id)
        .update({ last_synced_at: startedAt, last_error: null, matched_count: offers.size });
    });
    log.info('affiliate feed synced', { feedId: feed.id, matched: offers.size });
  } catch (err) {
    // Staré ceny ponecháme, zobrazia sa len kým nie sú príliš staré
    await db('affiliate_feeds')
      .where('id', feed.id)
      .update({ last_error: err.message.slice(0, 500) });
    log.warn('affiliate feed failed', { feedId: feed.id, err: err.message });
  }
}

let running = null;

/** Zosynchronizuje všetky aktívne feedy; súbežné volania sa spoja do jedného. */
function syncAll() {
  running ??= (async () => {
    const feeds = await db('affiliate_feeds').where('is_active', true);
    if (feeds.length === 0) return;
    const eans = await trackedEans();
    for (const feed of feeds) await syncFeed(feed, eans);
    cache.delPrefix('offers:');
  })().finally(() => {
    running = null;
  });
  return running;
}

// ---------------------------------------------------------------------------
// Použitie cien na webe
// ---------------------------------------------------------------------------

const MAX_AGE_MS = 3 * 86_400_000; // staršiu cenu radšej neukazujeme

/** Map ean → ponuky od najlacnejšej. */
async function loadOffers(rawEans) {
  const eans = [...new Set(rawEans.map(normalizeEan).filter(Boolean))].sort();
  if (eans.length === 0) return new Map();
  return cache.getOrSet('offers:' + eans.join(','), 300, async () => {
    const rows = await db('affiliate_offers as o')
      .join('affiliate_feeds as f', 'o.feed_id', 'f.id')
      .where('f.is_active', true)
      .whereIn('o.ean', eans)
      .where('o.updated_at', '>', new Date(Date.now() - MAX_AGE_MS))
      .orderBy('o.price')
      .select('o.ean', 'o.price', 'o.currency', 'o.url', 'f.shop_name');
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row.ean)) map.set(row.ean, []);
      map.get(row.ean).push({ ...row, price: Number(row.price) });
    }
    return map;
  });
}

const formatPrice = (offer) =>
  new Intl.NumberFormat('sk-SK', { style: 'currency', currency: offer.currency }).format(
    offer.price
  );

/** Do blokov „Kde kúpiť“ doplní aktuálnu cenu a odkaz podľa EAN. */
async function applyOffersToBlocks(blocks) {
  const rows = blocks.filter((b) => b.type === 'rvx_buy').flatMap((b) => b.items || []);
  const offers = await loadOffers(rows.map((r) => r.ean));
  if (offers.size === 0) return blocks;

  const update = (item) => {
    const list = offers.get(normalizeEan(item.ean));
    if (!list) return item;
    const shop = String(item.shop || '').trim().toLowerCase();
    // Vyplnený obchod = cena toho obchodu; prázdny = najlacnejšia ponuka
    const offer = shop ? list.find((o) => o.shop_name.toLowerCase() === shop) : list[0];
    if (!offer) return item;
    return { ...item, shop: offer.shop_name, price: formatPrice(offer), url: offer.url };
  };
  return blocks.map((b) => (b.type === 'rvx_buy' ? { ...b, items: (b.items || []).map(update) } : b));
}

module.exports = {
  parseFeed,
  parseItem,
  isPublicAddress,
  assertFeedUrl,
  syncAll,
  loadOffers,
  formatPrice,
  applyOffersToBlocks,
};

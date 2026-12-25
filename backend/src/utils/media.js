/**
 * Media utilities — kontrola, čistenie a spracovanie nahraných obrázkov.
 */

'use strict';

const path = require('path');
const fs = require('fs/promises');
const sharp = require('sharp');
const { v4: uuidv4 } = require('uuid');

const db = require('../db');
const log = require('../logger');
const config = require('../../../config');
const { sanitizeSvg } = require('./sanitize-svg');

const ORIGINALS_DIR = path.join(config.paths.uploads, 'originals');
const THUMBNAILS_DIR = path.join(config.paths.uploads, 'thumbnails');
const MEDIUM_DIR = path.join(config.paths.uploads, 'medium');

/** 'YYYY/MM' podpriečinok pre nové uploady — prehľadnosť na disku. */
function datePrefix() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  return `${yyyy}/${mm}`;
}

const EXT_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
};

const MIME_BY_FORMAT = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
};

function badImage(message) {
  return Object.assign(new Error(message), { code: 'BAD_IMAGE' });
}

/**
 * Zistí skutočný formát z obsahu súboru — typ, ktorý poslal prehliadač, sa dá
 * podvrhnúť — a odmietne všetko mimo povoleného zoznamu.
 */
async function inspectImage(filePath, allowedMimes) {
  let metadata;
  try {
    metadata = await sharp(filePath).metadata();
  } catch {
    throw badImage('Súbor nie je platný obrázok.');
  }
  const mime = MIME_BY_FORMAT[metadata.format];
  if (!mime || !allowedMimes.includes(mime)) throw badImage('Nepodporovaný typ obrázka.');
  return { mime, metadata };
}

/** Odstráni zo SVG skripty, udalosti a odkazy na cudzie zdroje. */
async function sanitizeSvgFile(filePath) {
  const clean = sanitizeSvg(await fs.readFile(filePath, 'utf8'));
  if (!clean) throw badImage('SVG súbor neobsahuje platnú grafiku.');
  await fs.writeFile(filePath, clean);
}

/** Fotka z mobilu nesie v EXIF aj GPS polohu — do webu ide bez nej. */
async function stripMetadata(filePath, metadata) {
  if (!metadata.exif && !metadata.xmp && !metadata.iptc) return;
  if ((metadata.pages || 1) > 1) return; // animácie nechávame bez zásahu
  const image = sharp(filePath).rotate().keepIccProfile();
  if (metadata.format === 'jpeg') image.jpeg({ quality: 95, chromaSubsampling: '4:4:4' });
  if (metadata.format === 'webp') image.webp({ quality: 95 });
  const buffer = await image.toBuffer();
  await fs.writeFile(filePath, buffer);
}

async function processImageUpload({
  file,
  uploaderId,
  altText,
  caption,
  allowedMimes = config.uploads.image.allowedMimes,
}) {
  if (!file || !file.path) throw new Error('No file provided');

  let mime;
  let metadata;
  let size;
  try {
    ({ mime, metadata } = await inspectImage(file.path, allowedMimes));
    if (mime === 'image/svg+xml') {
      await sanitizeSvgFile(file.path);
    } else {
      await stripMetadata(file.path, metadata);
      metadata = await sharp(file.path).metadata();
    }
    ({ size } = await fs.stat(file.path));
  } catch (err) {
    await fs.unlink(file.path).catch(() => {});
    throw err;
  }

  const ext = EXT_BY_MIME[mime];
  const uuid = uuidv4();
  const originalName = uuid + ext;
  const isSvg = mime === 'image/svg+xml';

  // YYYY/MM podpriečinky — nové uploady sa organizujú podľa mesiaca.
  // Staré súbory ostávajú v koreni originals/ atď. (DB drží relatívne cesty).
  const prefix = datePrefix();
  const originalsDir = path.join(ORIGINALS_DIR, prefix);
  const thumbnailsDir = path.join(THUMBNAILS_DIR, prefix);
  const mediumDir = path.join(MEDIUM_DIR, prefix);
  await fs.mkdir(originalsDir, { recursive: true });
  await fs.mkdir(thumbnailsDir, { recursive: true });
  await fs.mkdir(mediumDir, { recursive: true });

  const originalAbs = path.join(originalsDir, originalName);
  const originalRelative = 'originals/' + prefix + '/' + originalName;

  // 1) Move original
  try {
    await fs.rename(file.path, originalAbs);
  } catch (err) {
    await fs.copyFile(file.path, originalAbs);
    await fs.unlink(file.path).catch(() => {});
  }

  // 2) SVG — no thumbnail/medium needed, use original for all
  if (isSvg) {
    const inserted = await db('media').insert({
      type: 'image',
      original_path: originalRelative,
      thumbnail_path: originalRelative,
      medium_path: originalRelative,
      mime,
      size_bytes: size,
      width: null,
      height: null,
      original_filename: (file.originalname || '').slice(0, 255),
      alt_text: altText ? String(altText).slice(0, 255) : null,
      caption: caption ? String(caption).slice(0, 1000) : null,
      uploader_id: uploaderId,
    });
    const id = Array.isArray(inserted) ? inserted[0] : inserted;
    return { id, originalPath: originalRelative, thumbnailPath: originalRelative };
  }

  // 3) Generate thumbnail (400px WebP — menší súbor, zachová priehľadnosť)
  const thumbnailName = uuid + '.webp';
  const thumbnailAbs = path.join(thumbnailsDir, thumbnailName);
  const thumbnailRelative = 'thumbnails/' + prefix + '/' + thumbnailName;
  try {
    await sharp(originalAbs)
      .rotate()
      .resize(config.uploads.image.thumbnailWidth, null, { withoutEnlargement: true })
      .webp({ quality: 88 })
      .toFile(thumbnailAbs);
  } catch (err) {
    log.error('thumbnail generation failed', { err: err.message });
    await fs.unlink(originalAbs).catch(() => {});
    throw new Error('Nepodarilo sa vytvoriť náhľad obrázka.');
  }

  // 4) Generate medium (1200px WebP)
  const mediumName = uuid + '.webp';
  const mediumAbs = path.join(mediumDir, mediumName);
  let mediumPath = null;
  try {
    await sharp(originalAbs)
      .rotate()
      .resize(1200, null, { withoutEnlargement: true })
      .webp({ quality: 85 })
      .toFile(mediumAbs);
    mediumPath = 'medium/' + prefix + '/' + mediumName;
  } catch (err) {
    log.warn('medium generation failed (non-fatal)', { err: err.message });
  }

  // 5) DB insert
  const inserted = await db('media').insert({
    type: 'image',
    original_path: originalRelative,
    thumbnail_path: thumbnailRelative,
    medium_path: mediumPath,
    mime,
    size_bytes: size,
    width: metadata.width || null,
    height: metadata.height || null,
    original_filename: (file.originalname || '').slice(0, 255),
    alt_text: altText ? String(altText).slice(0, 255) : null,
    caption: caption ? String(caption).slice(0, 1000) : null,
    uploader_id: uploaderId,
  });

  const id = Array.isArray(inserted) ? inserted[0] : inserted;
  return {
    id,
    originalPath: originalRelative,
    thumbnailPath: thumbnailRelative,
  };
}

async function deleteMediaFiles(media) {
  const root = config.paths.uploads;
  if (media.original_path) {
    await fs.unlink(path.join(root, media.original_path)).catch(() => {});
  }
  if (media.thumbnail_path && media.thumbnail_path !== media.original_path) {
    await fs.unlink(path.join(root, media.thumbnail_path)).catch(() => {});
  }
  if (media.medium_path && media.medium_path !== media.original_path) {
    await fs.unlink(path.join(root, media.medium_path)).catch(() => {});
  }
}

/** Zrozumiteľná hláška pre chybu z multera. */
function uploadErrorMessage(err) {
  if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
    return 'Naraz môžeš nahrať maximálne 20 súborov.';
  }
  if (err.code === 'LIMIT_FILE_SIZE') {
    const mb = Math.floor(config.uploads.image.maxSizeBytes / (1024 * 1024));
    return `Súbor je príliš veľký (max ${mb} MB).`;
  }
  return err.message || 'Nahrávanie zlyhalo.';
}

module.exports = { processImageUpload, deleteMediaFiles, uploadErrorMessage };

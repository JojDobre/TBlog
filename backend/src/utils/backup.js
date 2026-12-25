/**
 * Záloha databázy a obrázkov
 *
 *   backups/db/YYYY-MM-DD_HHMM.sql.gz  — posledných BACKUP_KEEP kópií
 *   backups/uploads/…                  — priebežná kópia nahraných súborov
 *
 * Dump robíme cez existujúce spojenie, takže na hostingu nemusí byť mysqldump.
 * Obnova: gunzip -c backups/db/<súbor> | mysql -u … -p <databáza>
 */

'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const db = require('../db');
const log = require('../logger');
const config = require('../../../config');
const { localDate } = require('./time');

const DB_DIR = path.join(config.backup.dir, 'db');
const UPLOADS_DIR = path.join(config.backup.dir, 'uploads');
const FILE_RE = /^\d{4}-\d{2}-\d{2}_\d{4}\.sql\.gz$/;

const SKIP_DATA = new Set(['sessions']); // prihlásenia do zálohy nepatria
const BINARY_TYPES = new Set(['binary', 'varbinary', 'blob', 'tinyblob', 'mediumblob', 'longblob']);
const ROWS_PER_INSERT = 100;

const q = (name) => '`' + name.replace(/`/g, '``') + '`';

// ---------------------------------------------------------------------------
// Databáza
// ---------------------------------------------------------------------------

async function* dumpTable(conn, table) {
  const [[create]] = await conn.query(`SHOW CREATE TABLE ${q(table)}`);
  yield `\nDROP TABLE IF EXISTS ${q(table)};\n${create['Create Table']};\n`;
  if (SKIP_DATA.has(table)) return;

  const [columns] = await conn.query(
    `SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND EXTRA NOT LIKE '%GENERATED%'
      ORDER BY ORDINAL_POSITION`,
    [table]
  );
  const binary = columns.map((c) => BINARY_TYPES.has(c.type.toLowerCase()));
  const select = columns.map((c, i) => (binary[i] ? `HEX(${q(c.name)})` : q(c.name))).join(', ');
  const insert = `INSERT INTO ${q(table)} (${columns.map((c) => q(c.name)).join(', ')}) VALUES\n`;

  // Hodnoty čítame ako text presne tak, ako ich drží server (dátumy, čísla, JSON)
  const rows = conn.connection
    .query({
      sql: `SELECT ${select} FROM ${q(table)}`,
      rowsAsArray: true,
      typeCast: (field) => field.string('utf8'),
    })
    .stream();

  let batch = [];
  for await (const row of rows) {
    const values = row.map((value, i) => {
      if (value === null) return 'NULL';
      return binary[i] ? `X'${value}'` : conn.escape(value);
    });
    batch.push(`(${values.join(',')})`);
    if (batch.length === ROWS_PER_INSERT) {
      yield insert + batch.join(',\n') + ';\n';
      batch = [];
    }
  }
  if (batch.length) yield insert + batch.join(',\n') + ';\n';
}

async function* dumpDatabase(conn) {
  yield `-- Bytezone záloha ${new Date().toISOString()}\n` +
    "SET NAMES utf8mb4;\nSET time_zone='+00:00';\nSET FOREIGN_KEY_CHECKS=0;\n" +
    "SET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';\n";
  const [tables] = await conn.query(
    `SELECT TABLE_NAME AS name FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`
  );
  for (const { name } of tables) yield* dumpTable(conn, name);
  yield '\nSET FOREIGN_KEY_CHECKS=1;\n-- koniec zálohy\n';
}

async function backupDatabase(now) {
  await fsp.mkdir(DB_DIR, { recursive: true, mode: 0o700 });
  const time = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const file = path.join(DB_DIR, `${localDate(now)}_${time}.sql.gz`);
  const partial = file + '.part';

  const raw = await db.client.acquireConnection();
  const conn = raw.promise();
  try {
    // Všetky tabuľky z jedného okamihu, bez zamykania webu
    await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
    await pipeline(
      Readable.from(dumpDatabase(conn)),
      zlib.createGzip(),
      fs.createWriteStream(partial, { mode: 0o600 })
    );
    await fsp.rename(partial, file);
  } finally {
    await conn.query('ROLLBACK').catch(() => {});
    await db.client.releaseConnection(raw);
    await fsp.rm(partial, { force: true });
  }

  const { size } = await fsp.stat(file);
  return { file, size };
}

async function listBackups() {
  const names = await fsp.readdir(DB_DIR).catch(() => []);
  return names.filter((n) => FILE_RE.test(n)).sort();
}

async function pruneOldBackups() {
  const files = await listBackups();
  for (const name of files.slice(0, -config.backup.keep)) await fsp.rm(path.join(DB_DIR, name));
}

// ---------------------------------------------------------------------------
// Obrázky
// ---------------------------------------------------------------------------

async function copyNewFiles(from, to) {
  let copied = 0;
  await fsp.mkdir(to, { recursive: true });
  for (const entry of await fsp.readdir(from, { withFileTypes: true }).catch(() => [])) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      if (src !== path.join(config.paths.uploads, 'temp')) copied += await copyNewFiles(src, dst);
    } else if (entry.isFile()) {
      const [a, b] = await Promise.all([fsp.stat(src), fsp.stat(dst).catch(() => null)]);
      if (b && a.size === b.size && a.mtimeMs <= b.mtimeMs) continue;
      await fsp.copyFile(src, dst);
      copied++;
    }
  }
  return copied;
}

// ---------------------------------------------------------------------------

async function runBackup(now = new Date()) {
  const { file, size } = await backupDatabase(now);
  await pruneOldBackups();
  const copiedFiles = await copyNewFiles(config.paths.uploads, UPLOADS_DIR);
  log.info('backup done', { file: path.basename(file), size, copiedFiles });
  return { file, size, copiedFiles };
}

/** Posledná záloha pre dashboard, alebo null. */
async function lastBackup() {
  const name = (await listBackups()).pop();
  if (!name) return null;
  const stat = await fsp.stat(path.join(DB_DIR, name));
  return { name, at: stat.mtime, size: stat.size };
}

module.exports = { runBackup, lastBackup };

#!/usr/bin/env node
/** Okamžitá záloha databázy a obrázkov:  npm run backup */

'use strict';

const db = require('../src/db');
const { runBackup } = require('../src/utils/backup');

runBackup()
  .then(({ file, size, copiedFiles }) => {
    console.log(`✅  ${file} (${Math.round(size / 1024)} KB), nových obrázkov: ${copiedFiles}`);
  })
  .catch((err) => {
    console.error('❌  Záloha zlyhala: ' + err.message);
    process.exitCode = 1;
  })
  .finally(() => db.destroy());

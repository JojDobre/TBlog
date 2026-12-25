#!/usr/bin/env node
/**
 * Núdzová obnova prístupu do administrácie (keď nefunguje e-mail ani 2FA).
 *
 *   npm run reset:password                       — nové heslo
 *   npm run reset:password -- --disable-2fa      — nové heslo + vypnutie 2FA
 */

'use strict';

const { promptVisible, promptHidden } = require('./lib/prompt');
const db = require('../src/db');
const auth = require('../src/utils/auth');
const totp = require('../src/utils/totp');

async function main() {
  const nickname = await promptVisible('Nickname účtu: ');
  const user = await db('users').where('nickname', nickname).first();
  if (!user) throw new Error(`Účet „${nickname}“ neexistuje.`);

  const password = await promptHidden('Nové heslo: ');
  const invalid = auth.validatePassword(password);
  if (invalid) throw new Error(invalid);
  if ((await promptHidden('Nové heslo znova: ')) !== password) {
    throw new Error('Heslá sa nezhodujú.');
  }

  await auth.changePassword(user.id, password);
  if (process.argv.includes('--disable-2fa')) await totp.disable(user.id);
  console.log(`✅  Heslo účtu ${user.nickname} (${user.role}) je zmenené, všetky zariadenia odhlásené.`);
}

main()
  .catch((err) => {
    console.error('❌  ' + err.message);
    process.exitCode = 1;
  })
  .finally(() => db.destroy());

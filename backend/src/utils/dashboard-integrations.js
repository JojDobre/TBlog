/**
 * Dáta pre karty Bezpečnosť, Rýchlosť a Kľúčové slová na stránke Štatistiky.
 */

'use strict';

const db = require('../db');
const config = require('../../../config');
const google = require('../integrations/google');
const { lastBackup } = require('./backup');

async function loadSecurityStats() {
  const dayAgo = new Date(Date.now() - 86_400_000);
  const [failed, staff, backup] = await Promise.all([
    db('login_attempts')
      .where('success', false)
      .where('attempted_at', '>=', dayAgo)
      .count({ c: '*' })
      .first(),
    db('users')
      .whereIn('role', ['admin', 'editor'])
      .select(db.raw('COUNT(*) as total, COUNT(totp_enabled_at) as enabled'))
      .first(),
    lastBackup(),
  ]);
  return {
    failedLogins24h: Number(failed.c),
    staff2fa: { total: Number(staff.total), enabled: Number(staff.enabled) },
    backup: { enabled: config.backup.enabled, last: backup },
  };
}

async function loadIntegrationStats() {
  const rows = await db('integration_cache').whereIn('key', ['pagespeed', 'keywords']);
  const read = (key, enabled) => {
    const row = rows.find((r) => r.key === key);
    const payload = row?.payload;
    return {
      enabled,
      data: typeof payload === 'string' ? JSON.parse(payload) : payload || null,
      error: row?.error || null,
      fetchedAt: row?.fetched_at || null,
    };
  };
  return {
    pageSpeed: read('pagespeed', google.pageSpeedEnabled()),
    keywords: read('keywords', google.searchConsoleEnabled()),
  };
}

module.exports = { loadSecurityStats, loadIntegrationStats };

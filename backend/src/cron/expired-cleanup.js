/**
 * Cron: expired cleanup
 *
 * Zmaže údaje, ktoré už na nič neslúžia: staré pokusy o prihlásenie, odkazy
 * na obnovu hesla a nikdy nepotvrdené prihlásenia do newslettera.
 */

'use strict';

const db = require('../db');
const log = require('../logger');

const daysAgo = (n) => new Date(Date.now() - n * 86_400_000);

module.exports = async function expiredCleanup() {
  const attempts = await db('login_attempts').where('attempted_at', '<', daysAgo(30)).del();
  const resets = await db('password_reset_tokens').where('expires_at', '<', daysAgo(1)).del();
  const unconfirmed = await db('newsletter_subscribers')
    .where('is_active', false)
    .whereNull('unsubscribed_at')
    .whereNull('confirmed_at')
    .where('confirm_sent_at', '<', daysAgo(14))
    .del();
  log.info('cron:expired-cleanup done', { attempts, resets, unconfirmed });
};

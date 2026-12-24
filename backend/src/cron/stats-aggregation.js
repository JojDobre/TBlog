/**
 * Cron: stats aggregation
 *
 * Schedule: denne 03:30.
 * Akcia: zosumarizuje ukončené dni z `page_visits` do `page_visits_daily`
 *        (vrátane dní, keď server nebežal) a zmaže surové záznamy staršie ako
 *        RAW_STATS_RETENTION_DAYS. Súčty ostávajú natrvalo.
 */

'use strict';

const log = require('../logger');
const db = require('../db');
const config = require('../../../config');
const { localDate } = require('../utils/time');

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

module.exports = async function statsAggregation(now = new Date()) {
  const today = startOfDay(now);

  const last = await db('page_visits_daily')
    .select(db.raw("DATE_FORMAT(MAX(date), '%Y-%m-%d') as day"))
    .first();
  const oldest = await db('page_visits').min({ at: 'viewed_at' }).first();
  if (!oldest.at) return;

  // Posledný spracovaný deň prepočítame znova, ak by bol neúplný
  let day = startOfDay(new Date(oldest.at));
  if (last.day) {
    const lastDay = new Date(last.day + 'T00:00:00');
    if (lastDay > day) day = lastDay;
  }

  let days = 0;
  for (; day < today; day = addDays(day, 1)) {
    await db.raw(
      `INSERT INTO page_visits_daily (date, path, article_id, page_id, views, unique_visitors)
       SELECT ?, LEFT(path, 191), MAX(article_id), MAX(page_id), COUNT(*), COUNT(DISTINCT ip_hash)
         FROM page_visits
        WHERE viewed_at >= ? AND viewed_at < ?
        GROUP BY LEFT(path, 191)
       ON DUPLICATE KEY UPDATE views = VALUES(views), unique_visitors = VALUES(unique_visitors),
         article_id = VALUES(article_id), page_id = VALUES(page_id)`,
      [localDate(day), day, addDays(day, 1)]
    );
    days++;
  }

  // Celé dni, aby sa čiastočne zmazaný deň nikdy neprepočítal na menšie číslo
  const cutoff = addDays(today, -config.defaults.rawStatsRetentionDays);
  const purged = await db('page_visits').where('viewed_at', '<', cutoff).del();

  log.info('cron:stats-aggregation done', { days, purged });
};

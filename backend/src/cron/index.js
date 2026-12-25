/**
 * Cron orchestrator
 *
 * Spustí všetky cron joby pri štarte servera. Drží referencie na ich
 * task objekty, aby sa dali zastaviť pri graceful shutdowne.
 *
 * Časy sú v časovom pásme redakcie (APP_TIMEZONE).
 */

'use strict';

const cron = require('node-cron');
const config = require('../../../config');
const log = require('../logger');
const google = require('../integrations/google');
const affiliateFeeds = require('../integrations/affiliate-feeds');
const newsletterSender = require('../integrations/newsletter-sender');
const { runBackup } = require('../utils/backup');

const trashCleanup = require('./trash-cleanup');
const statsAggregation = require('./stats-aggregation');
const scheduledPublish = require('./scheduled-publish');
const expiredCleanup = require('./expired-cleanup');

const JOBS = [
  { name: 'newsletter-queue', schedule: '* * * * *', run: newsletterSender.processQueue },
  { name: 'scheduled-publish', schedule: '*/5 * * * *', run: scheduledPublish },
  { name: 'backup', schedule: '15 2 * * *', run: () => runBackup(), when: config.backup.enabled },
  { name: 'trash-cleanup', schedule: '0 3 * * *', run: trashCleanup },
  { name: 'expired-cleanup', schedule: '10 3 * * *', run: expiredCleanup },
  { name: 'stats-aggregation', schedule: '30 3 * * *', run: () => statsAggregation() },
  { name: 'google-stats', schedule: '20 4 * * *', run: google.refresh },
  { name: 'affiliate-feeds', schedule: '40 */6 * * *', run: affiliateFeeds.syncAll },
];

const tasks = [];

function start() {
  for (const { name, schedule, run, when = true } of JOBS) {
    if (!when) continue;
    const task = async () => {
      try {
        await run();
      } catch (err) {
        log.error(`cron:${name} failed`, { err: err.message, stack: err.stack });
      }
    };
    tasks.push(cron.schedule(schedule, task, { timezone: config.app.timezone, noOverlap: true }));
  }
  log.info('Cron jobs scheduled', { count: tasks.length });
}

function stop() {
  for (const t of tasks) {
    try {
      t.stop();
    } catch {
      /* noop */
    }
  }
  tasks.length = 0;
  log.info('Cron jobs stopped');
}

module.exports = { start, stop };

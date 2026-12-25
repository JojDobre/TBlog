/**
 * 040 — Newsletter: potvrdenie odberu (double opt-in) a odosielanie kampaní
 */

exports.up = async function (knex) {
  await knex.schema.alterTable('newsletter_subscribers', (t) => {
    t.string('confirm_token', 64).nullable().index('idx_newsletter_confirm_token');
    t.datetime('confirm_sent_at').nullable();
    t.datetime('confirmed_at').nullable();
  });

  await knex.schema.createTable('newsletter_campaigns', (t) => {
    t.bigIncrements('id');
    t.string('subject', 200).notNullable();
    t.text('intro').nullable();
    t.json('article_ids').notNullable();
    t.enu('status', ['draft', 'sending', 'sent']).notNullable().defaultTo('draft');
    t.bigInteger('created_by').unsigned().nullable();
    t.datetime('started_at').nullable();
    t.datetime('finished_at').nullable();
    t.datetime('created_at').notNullable().defaultTo(knex.fn.now());
    t.datetime('updated_at')
      .notNullable()
      .defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));

    t.foreign('created_by').references('id').inTable('users').onDelete('SET NULL');
    t.index('status', 'idx_newsletter_campaigns_status');
  });

  await knex.schema.createTable('newsletter_sends', (t) => {
    t.bigIncrements('id');
    t.bigInteger('campaign_id').unsigned().notNullable();
    t.bigInteger('subscriber_id').unsigned().notNullable();
    t.enu('status', ['queued', 'sending', 'sent', 'failed', 'skipped'])
      .notNullable()
      .defaultTo('queued');
    t.string('error', 255).nullable();
    t.datetime('updated_at')
      .notNullable()
      .defaultTo(knex.raw('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'));

    t.foreign('campaign_id').references('id').inTable('newsletter_campaigns').onDelete('CASCADE');
    t.foreign('subscriber_id')
      .references('id')
      .inTable('newsletter_subscribers')
      .onDelete('CASCADE');
    t.unique(['campaign_id', 'subscriber_id'], { indexName: 'uq_newsletter_sends' });
    t.index(['status', 'campaign_id'], 'idx_newsletter_sends_status');
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('newsletter_sends');
  await knex.schema.dropTableIfExists('newsletter_campaigns');
  await knex.schema.alterTable('newsletter_subscribers', (t) => {
    t.dropColumn('confirm_token');
    t.dropColumn('confirm_sent_at');
    t.dropColumn('confirmed_at');
  });
};

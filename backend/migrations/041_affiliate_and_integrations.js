/**
 * 041 — Affiliate ceny z feedov obchodov a cache externých API
 *
 * Z feedu sa ukladajú len produkty, ktorých EAN niekde na webe používame
 * (blok „Kde kúpiť“ v článku alebo položka rebríčka), nie celý feed.
 */

exports.up = async function (knex) {
  await knex.schema.createTable('affiliate_feeds', (t) => {
    t.bigIncrements('id');
    t.string('shop_name', 120).notNullable();
    t.string('feed_url', 1000).notNullable();
    t.boolean('is_active').notNullable().defaultTo(true);
    t.datetime('last_synced_at').nullable();
    t.string('last_error', 500).nullable();
    t.integer('matched_count').unsigned().notNullable().defaultTo(0);
    t.datetime('created_at').notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('affiliate_offers', (t) => {
    t.bigIncrements('id');
    t.bigInteger('feed_id').unsigned().notNullable();
    t.string('ean', 14).notNullable();
    t.string('product_name', 255).notNullable();
    t.decimal('price', 10, 2).notNullable();
    t.string('currency', 3).notNullable().defaultTo('EUR');
    t.string('url', 1000).notNullable();
    t.datetime('updated_at').notNullable();

    t.foreign('feed_id').references('id').inTable('affiliate_feeds').onDelete('CASCADE');
    t.unique(['feed_id', 'ean'], { indexName: 'uq_affiliate_offers_feed_ean' });
    t.index('ean', 'idx_affiliate_offers_ean');
  });

  await knex.schema.alterTable('ranking_items', (t) => {
    t.string('ean', 14).nullable();
  });

  await knex.schema.createTable('integration_cache', (t) => {
    t.string('key', 100).primary();
    t.json('payload').nullable();
    t.string('error', 500).nullable();
    t.datetime('fetched_at').notNullable();
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('integration_cache');
  await knex.schema.alterTable('ranking_items', (t) => {
    t.dropColumn('ean');
  });
  await knex.schema.dropTableIfExists('affiliate_offers');
  await knex.schema.dropTableIfExists('affiliate_feeds');
};

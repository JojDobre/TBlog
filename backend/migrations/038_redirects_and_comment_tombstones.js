/**
 * 038 — Presmerovania po zmene adresy a „náhrobky“ zmazaných komentárov
 *
 * slug_redirects: keď sa článku/stránke/… zmení slug, stará adresa vráti 301.
 * comments.deleted_at: autor zmazal komentár, na ktorý už niekto odpovedal —
 * odpovede ostávajú, text komentára sa vymaže.
 */

exports.up = async function (knex) {
  await knex.schema.createTable('slug_redirects', (t) => {
    t.bigIncrements('id');
    t.enu('entity_type', ['article', 'page', 'ranking', 'category', 'tag', 'rubric']).notNullable();
    t.string('old_slug', 255).notNullable();
    t.bigInteger('entity_id').unsigned().notNullable();
    t.datetime('created_at').notNullable().defaultTo(knex.fn.now());

    t.unique(['entity_type', 'old_slug'], { indexName: 'uq_slug_redirects_type_slug' });
    t.index(['entity_type', 'entity_id'], 'idx_slug_redirects_entity');
  });

  await knex.schema.alterTable('comments', (t) => {
    t.datetime('deleted_at').nullable();
  });
};

exports.down = async function (knex) {
  await knex.schema.alterTable('comments', (t) => {
    t.dropColumn('deleted_at');
  });
  await knex.schema.dropTableIfExists('slug_redirects');
};

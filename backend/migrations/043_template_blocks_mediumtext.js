/**
 * Šablóna z veľkej recenzie sa nezmestila do TEXT (64 kB).
 */

'use strict';

exports.up = (knex) =>
  knex.raw('ALTER TABLE article_templates MODIFY blocks_json MEDIUMTEXT NOT NULL');

exports.down = (knex) => knex.raw('ALTER TABLE article_templates MODIFY blocks_json TEXT NOT NULL');

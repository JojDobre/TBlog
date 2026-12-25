/**
 * 037 — Reset hesla cez e-mail a dvojfaktorové prihlásenie
 */

exports.up = async function (knex) {
  await knex.schema.createTable('password_reset_tokens', (t) => {
    t.bigIncrements('id');
    t.bigInteger('user_id').unsigned().notNullable();
    t.specificType('token_hash', 'CHAR(64)').notNullable(); // sha256, nikdy nie samotný token
    t.datetime('expires_at').notNullable();
    t.datetime('created_at').notNullable().defaultTo(knex.fn.now());

    t.foreign('user_id').references('id').inTable('users').onDelete('CASCADE');
    t.unique('token_hash', { indexName: 'uq_password_reset_tokens_hash' });
  });

  await knex.schema.alterTable('users', (t) => {
    t.string('totp_secret', 255).nullable(); // zašifrované (utils/totp.js)
    t.datetime('totp_enabled_at').nullable();
    t.bigInteger('totp_last_step').unsigned().nullable(); // ochrana pred opakovaním kódu
  });

  await knex.schema.createTable('user_recovery_codes', (t) => {
    t.bigIncrements('id');
    t.bigInteger('user_id').unsigned().notNullable();
    t.specificType('code_hash', 'CHAR(64)').notNullable();
    t.datetime('created_at').notNullable().defaultTo(knex.fn.now());

    t.foreign('user_id').references('id').inTable('users').onDelete('CASCADE');
    t.unique(['user_id', 'code_hash'], { indexName: 'uq_user_recovery_codes' });
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('user_recovery_codes');
  await knex.schema.alterTable('users', (t) => {
    t.dropColumn('totp_secret');
    t.dropColumn('totp_enabled_at');
    t.dropColumn('totp_last_step');
  });
  await knex.schema.dropTableIfExists('password_reset_tokens');
};

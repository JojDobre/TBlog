/**
 * knex configuration
 *
 * Načítava connection údaje z config.js (a teda z .env), aby existoval
 * len JEDEN zdroj pravdy. knex CLI (npm run migrate, seed) tento súbor
 * očakáva v rooti projektu.
 */

const config = require('./config');

const baseConnection = {
  host: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  charset: config.db.charset,
  timezone: config.db.timezone,
};

/**
 * CURRENT_TIMESTAMP v DB sa riadi zónou spojenia. Aplikácia číta všetky dátumy
 * ako UTC, preto si UTC vynútime aj tu (hosting máva server v SELČ).
 */
function useUtc(conn, done) {
  conn.query("SET time_zone = '+00:00'", (err) => done(err, conn));
}

const baseKnex = {
  client: config.db.client,
  migrations: {
    directory: config.paths.migrations,
    tableName: 'knex_migrations',
    extension: 'js',
  },
  seeds: {
    directory: config.paths.seeds,
    extension: 'js',
  },
  pool: { min: 2, max: 10, afterCreate: useUtc },
};

module.exports = {
  development: {
    ...baseKnex,
    connection: baseConnection,
    debug: false, // zapni na true ak chceš vidieť všetky SQL queries
  },

  production: {
    ...baseKnex,
    connection: {
      ...baseConnection,
      ssl: config.db.ssl ? { rejectUnauthorized: config.db.sslVerify } : undefined,
    },
  },

  // Test prostredie — npm test
  test: {
    ...baseKnex,
    connection: {
      ...baseConnection,
      database: config.db.database + '_test',
    },
    pool: { min: 1, max: 5, afterCreate: useUtc },
  },
};

/**
 * Vyhľadávanie v článkoch cez FULLTEXT index (title, search_text).
 *
 * Každé slovo musí v článku byť, stačí jeho začiatok („recenz“ nájde recenziu
 * aj recenzie). Slová kratšie než 3 znaky index neobsahuje („M5“, „TV“), tie
 * sa hľadajú cez LIKE.
 */

'use strict';

const MIN_TOKEN = 3; // innodb_ft_min_token_size
const MAX_TOKENS = 8;

const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');

function parseQuery(q) {
  const tokens = (String(q).match(/[\p{L}\p{N}]+/gu) || []).slice(0, MAX_TOKENS);
  return {
    long: tokens.filter((t) => t.length >= MIN_TOKEN),
    short: tokens.filter((t) => t.length < MIN_TOKEN),
  };
}

const MATCH = 'MATCH(articles.title, articles.search_text) AGAINST (? IN BOOLEAN MODE)';

/** Pridá podmienku aj zoradenie podľa zhody. `mode`: 'fulltext' | 'like' */
function applySearch(qb, q, mode = 'fulltext') {
  const phrase = `%${escapeLike(q)}%`;
  const { long, short } = parseQuery(q);

  if (mode === 'like' || long.length === 0) {
    return qb.where((w) =>
      w
        .where('articles.title', 'like', phrase)
        .orWhere('articles.excerpt', 'like', phrase)
        .orWhere('articles.search_text', 'like', phrase)
    );
  }

  const expression = long.map((t) => `+${t}*`).join(' ');
  qb.whereRaw(MATCH, [expression]);
  for (const t of short) {
    const like = `%${escapeLike(t)}%`;
    qb.where((w) =>
      w.where('articles.title', 'like', like).orWhere('articles.search_text', 'like', like)
    );
  }
  return qb;
}

/** Najprv zhoda v názve, potom relevancia, potom novšie. */
function orderByRelevance(qb, q) {
  const { long } = parseQuery(q);
  qb.orderByRaw('(articles.title LIKE ?) DESC', [`%${escapeLike(q)}%`]);
  if (long.length) qb.orderByRaw(`${MATCH} DESC`, [long.map((t) => `${t}*`).join(' ')]);
  return qb.orderBy('articles.published_at', 'desc');
}

module.exports = { applySearch, orderByRelevance, parseQuery };

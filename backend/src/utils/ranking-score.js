/**
 * Skóre položky rebríčka.
 *
 * Priemerovať sa dajú len známky (1–10). Batéria v mAh alebo hmotnosť v gramoch
 * do skóre nepatria, inak vyjdú čísla ako „2504,8“.
 */

'use strict';

const db = require('../db');

const NUMERIC_TYPES = ['score_1_10', 'decimal', 'integer'];

/**
 * @param {object} item      položka (override_score)
 * @param {Array}  criteria  kritériá rebríčka (id, field_type, is_total)
 * @param {Array}  values    hodnoty položky (criterion_id, value_decimal)
 * @returns {number|null}
 */
function computeItemScore(item, criteria, values) {
  if (item.override_score !== null && item.override_score !== undefined) {
    return Number(item.override_score);
  }
  const numberFor = (criterion) => {
    const row = values.find((v) => Number(v.criterion_id) === Number(criterion.id));
    return row && row.value_decimal !== null ? Number(row.value_decimal) : null;
  };

  // Kritérium označené ako „celkové skóre“ má prednosť
  const total = criteria.find((c) => c.is_total && NUMERIC_TYPES.includes(c.field_type));
  if (total) {
    const value = numberFor(total);
    if (value !== null) return value;
  }

  const grades = criteria.filter((c) => c.field_type === 'score_1_10');
  const used = grades.length
    ? grades
    : criteria.filter((c) => c.field_type === 'decimal' && !c.unit);
  const numbers = used.map(numberFor).filter((n) => n !== null);
  if (!numbers.length) return null;
  return Math.round((numbers.reduce((a, b) => a + b, 0) / numbers.length) * 10) / 10;
}

/** Hodnota kritéria na výpis: text, číslo podľa typu, alebo pomlčka. */
function formatCriterionValue(criterion, value) {
  if (value && value.value_text) return value.value_text;
  if (!value || value.value_decimal === null) return '—';
  const n = Number(value.value_decimal);
  if (criterion.field_type === 'score_1_10') return n.toFixed(1);
  return n.toLocaleString('sk-SK', { maximumFractionDigits: 2 });
}

/** Číslo z formulára; berie aj desatinnú čiarku. Prázdne alebo neplatné → null. */
function parseNumber(raw) {
  const text = String(raw ?? '')
    .trim()
    .replace(',', '.');
  const n = text === '' ? NaN : Number(text);
  return Number.isFinite(n) ? n : null;
}

/** Zoradí položky ručne alebo podľa skóre; položky bez skóre sú vždy na konci. */
function sortRankingItems(items, ranking, key = 'score') {
  const position = (i) => i.manual_position ?? Number.MAX_SAFE_INTEGER;
  const dir = ranking.sort_direction === 'asc' ? 1 : -1;
  return items.sort((a, b) => {
    if (ranking.admin_override) return position(a) - position(b);
    if (a[key] === null || b[key] === null) return (a[key] === null) - (b[key] === null);
    return (a[key] - b[key]) * dir;
  });
}

/** Celkové hodnotenie z bloku „rating“ v obsahu recenzie. */
function ratingFromContent(content) {
  try {
    const blocks = typeof content === 'string' ? JSON.parse(content) : content;
    if (!Array.isArray(blocks)) return null;
    const rating = blocks.find((b) => b.type === 'rating' && b.total_score);
    return rating ? Number(rating.total_score) : null;
  } catch {
    return null;
  }
}

/**
 * Skóre recenzií: najprv hodnotenie priamo v článku, potom skóre z rebríčka.
 * @returns {Promise<Map<number, number>>} id článku → skóre
 */
async function loadReviewScores(articleIds) {
  const scores = new Map();
  if (!articleIds.length) return scores;

  const [articles, items] = await Promise.all([
    db('articles').whereIn('id', articleIds).select('id', 'content'),
    db('ranking_items')
      .whereIn('article_id', articleIds)
      .select('id', 'ranking_id', 'article_id', 'override_score'),
  ]);
  for (const a of articles) {
    const score = ratingFromContent(a.content);
    if (score !== null) scores.set(Number(a.id), score);
  }
  if (!items.length) return scores;

  const [criteria, values] = await Promise.all([
    db('ranking_criteria').whereIn(
      'ranking_id',
      items.map((i) => i.ranking_id)
    ),
    db('ranking_item_values').whereIn(
      'ranking_item_id',
      items.map((i) => i.id)
    ),
  ]);
  for (const item of items) {
    const articleId = Number(item.article_id);
    if (scores.has(articleId)) continue;
    const score = computeItemScore(
      item,
      criteria.filter((c) => c.ranking_id === item.ranking_id),
      values.filter((v) => v.ranking_item_id === item.id)
    );
    if (score !== null) scores.set(articleId, score);
  }
  return scores;
}

module.exports = {
  parseNumber,
  sortRankingItems,
  computeItemScore,
  formatCriterionValue,
  ratingFromContent,
  loadReviewScores,
};

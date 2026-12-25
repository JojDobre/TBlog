/**
 * Práca s časom redakcie (APP_TIMEZONE; config.js podľa neho nastaví proces).
 * Databáza ukladá všetko v UTC.
 */

'use strict';

const pad = (n) => String(n).padStart(2, '0');

/** Posun oproti UTC v tvare '+02:00' pre MySQL CONVERT_TZ. */
function utcOffset(date = new Date()) {
  const min = -date.getTimezoneOffset();
  const abs = Math.abs(min);
  return `${min < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 'YYYY-MM-DD' v lokálnom čase. */
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Hodnota pre <input type="datetime-local"> alebo '' */
function toDatetimeLocal(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

module.exports = { utcOffset, localDate, toDatetimeLocal };

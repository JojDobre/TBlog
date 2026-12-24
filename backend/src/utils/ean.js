'use strict';

/** Vráti EAN len z číslic (8–14) bez úvodných núl navyše, inak null. */
function normalizeEan(value) {
  const digits = String(value ?? '').replace(/[\s-]/g, '');
  return /^\d{8,14}$/.test(digits) ? digits.replace(/^0+(?=\d{8})/, '') : null;
}

module.exports = { normalizeEan };

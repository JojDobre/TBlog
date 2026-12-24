/**
 * Čistenie SVG — odstráni skripty, udalosti (onload…) a <foreignObject>.
 */

'use strict';

const createDOMPurify = require('dompurify');
const { JSDOM } = require('jsdom');

const purify = createDOMPurify(new JSDOM('').window);

// Odkazy a url() smú smerovať len dovnútra obrázka
purify.addHook('uponSanitizeAttribute', (node, data) => {
  const isLink = data.attrName === 'href' || data.attrName === 'xlink:href';
  if (isLink && !/^\s*(#|data:image\/(png|jpe?g|webp|gif);)/i.test(data.attrValue)) {
    data.keepAttr = false;
  }
});

function sanitizeSvg(source) {
  const clean = purify
    .sanitize(source, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_TAGS: ['use'],
      ADD_ATTR: ['xmlns', 'xmlns:xlink'],
      FORBID_TAGS: ['foreignObject', 'script', 'a'],
    })
    .trim();
  if (!/^<svg[\s>]/i.test(clean)) return null;
  return /\sxmlns=/.test(clean.slice(0, clean.indexOf('>')))
    ? clean
    : clean.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}

module.exports = { sanitizeSvg };

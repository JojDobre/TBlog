/**
 * Vzhľad z nastavení: accent farba, vlastné CSS a predvolená téma.
 *
 * Hodnoty píše admin ručne a idú priamo do <style>, preto sa farba prísne
 * validuje a z CSS sa odstráni možnosť uzavrieť tag.
 */

'use strict';

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const FUNC_RE = /^(?:oklch|oklab|rgb|hsl|lch|lab)\([0-9a-z.,%\s/+-]{3,80}\)$/i;

function safeColor(value) {
  const v = String(value || '').trim();
  return HEX_RE.test(v) || FUNC_RE.test(v) ? v : null;
}

/** Čitateľná farba textu na danom pozadí (len pre hex; inak nechá CSS). */
function readableOn(hex) {
  if (!HEX_RE.test(hex)) return null;
  const full = hex.length === 4 ? hex.replace(/[0-9a-f]/gi, '$&$&') : hex;
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.179 ? '#0b0f0d' : '#ffffff';
}

function buildTheme(settings = {}) {
  let css = '';
  const accent = safeColor(settings.accent_color);
  if (accent) {
    const fg = readableOn(accent);
    css +=
      ':root,[data-theme="dark"],[data-theme="light"]{' +
      `--accent:${accent};` +
      `--accent-hover:color-mix(in oklab, ${accent} 88%, white);` +
      `--accent-soft:color-mix(in oklab, ${accent} 16%, transparent);` +
      (fg ? `--accent-fg:${fg};` : '') +
      '}\n';
  }
  if (settings.custom_css) css += String(settings.custom_css).replace(/<\/(style)/gi, '<\\/$1');

  const theme = String(settings.theme_default || '').toLowerCase();
  return { css, defaultTheme: ['light', 'dark', 'auto'].includes(theme) ? theme : 'dark' };
}

module.exports = { buildTheme, safeColor };

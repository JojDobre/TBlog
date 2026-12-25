/**
 * Verzia menu zo statických stránok. Zvýši sa pri každej zmene stránky, takže
 * hlavička a pätička nemusia čakať na vypršanie cache.
 */

'use strict';

let current = 0;

module.exports = {
  version: () => current,
  bump: () => {
    current += 1;
  },
};

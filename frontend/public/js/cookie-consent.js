(function () {
  var KEY = 'bz_consent';
  var el = document.getElementById('cookie-consent');
  if (!el) return;

  var saved = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch (e) {
    /* úložisko je zakázané */
  }
  if (!saved) el.style.display = '';

  el.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-consent]');
    if (!btn) return;
    var choice = btn.getAttribute('data-consent');
    try {
      localStorage.setItem(KEY, choice);
    } catch (err) {
      /* voľba platí aspoň pre túto stránku */
    }
    el.style.display = 'none';
    window.bzApplyConsent(choice);
  });

  // Zmena voľby z pätičky
  document.querySelectorAll('[data-consent-open]').forEach(function (link) {
    link.addEventListener('click', function () {
      el.style.display = '';
      el.querySelector('button').focus();
    });
  });
})();

// Google Consent Mode v2 — musí bežať PRED analytics scriptom
// Načítava sa SYNCHRONNE (bez defer) v head.ejs
//
// Voľba je v localStorage pod `bz_consent`: necessary | analytics | all.
// Kým si návštevník nevyberie, a pri „Len nutné“, je zakázané všetko.
(function () {
  window.dataLayer = window.dataLayer || [];
  if (!window.gtag) {
    window.gtag = function () {
      window.dataLayer.push(arguments);
    };
  }

  function state(choice) {
    var ads = choice === 'all' ? 'granted' : 'denied';
    return {
      ad_storage: ads,
      ad_user_data: ads,
      ad_personalization: ads,
      analytics_storage: choice === 'all' || choice === 'analytics' ? 'granted' : 'denied',
    };
  }

  window.bzApplyConsent = function (choice) {
    window.gtag('consent', 'update', state(choice));
  };

  window.gtag('consent', 'default', state(null));
  var saved = null;
  try {
    saved = localStorage.getItem('bz_consent');
  } catch (e) {
    /* úložisko je zakázané — berieme to ako nesúhlas */
  }
  if (saved) window.bzApplyConsent(saved);
})();

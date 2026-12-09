// Puts the red incident banner at the top of any page. It reads only the small
// status-now.json file: no Worker and no database request. An open incident
// keeps its banner even when the checks stopped; the banner then carries the
// last check time. Every error path is silent, so a missing or broken file
// leaves the page exactly as it was.
(function () {
  var STYLE_ID = 'incident-banner-style';
  // Versioned so a cached script never pairs with a newer banner loader.
  var LIB = './scripts/status-lib.js?v=5';

  function paint(lib, data) {
    var html = lib.bannerHtml(data, new Date());
    if (!html || !document.body) return;

    if (!document.getElementById(STYLE_ID) && document.head) {
      var style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = lib.BANNER_CSS;
      document.head.appendChild(style);
    }

    var holder = document.createElement('div');
    holder.innerHTML = html;
    var banner = holder.firstElementChild;
    if (banner) document.body.insertBefore(banner, document.body.firstChild);
  }

  try {
    fetch('./status-now.json', { cache: 'no-store' })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (!data) return;
        return import(LIB).then(function (lib) {
          paint(lib, data);
        });
      })
      .catch(function () {
        // No banner, and no change to the page.
      });
  } catch (error) {
    // Never break the page for a banner.
  }
})();

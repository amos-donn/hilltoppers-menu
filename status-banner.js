// Puts the red incident banner at the top of any page. It reads the Worker's
// status.json first, because that file is written every five minutes by the
// Worker's own timer, and falls back to the small status-now.json file on this
// site when that request fails. An open incident keeps its banner even when the
// checks stopped; the banner then carries the last check time. Every error path
// is silent, so a missing or broken file leaves the page exactly as it was.
(function () {
  var STYLE_ID = 'incident-banner-style';
  // Versioned so a cached script never pairs with a newer banner loader.
  var LIB = './scripts/status-lib.js?v=10';
  var WORKER = 'https://hilltoppers-menu-ratings.amos-donn.workers.dev/status.json';
  var SITE = './status-now.json';

  function read(url) {
    return fetch(url, { cache: 'no-store' }).then(function (response) {
      return response.ok ? response.json() : null;
    });
  }

  // Which page is this bar on? An incident that is not felt here shows nothing:
  // a dead poll must not banner the menu.
  function pageName() {
    var path = String(location.pathname || '');
    if (/\/polls/.test(path)) return 'polls';
    if (/dashboard/.test(path)) return 'dashboard';
    return 'menu';
  }

  // Embedded in another page (the shop's page on the school site)? Comparing the
  // two windows is allowed across origins; reading `window.top` is not, so a
  // failure is treated as framed and opens a new tab rather than trapping.
  function inFrame() {
    try {
      return window.self !== window.top;
    } catch (error) {
      return true;
    }
  }

  function paint(lib, data) {
    var html = lib.bannerHtml(data, new Date(), pageName(), inFrame());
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
    read(WORKER)
      .catch(function () {
        return null;
      })
      .then(function (data) {
        // The Worker answers with both the newest check time and the open
        // incident, so one file is enough for the bar.
        return data || read(SITE).catch(function () {
          return null;
        });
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

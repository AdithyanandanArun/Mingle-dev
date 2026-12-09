/* Install support: keep the device status bar in step with Mingle's theme and register the app shell. */
(function () {
  'use strict';

  var themeColors = { dark: '#151515', light: '#fafafa' };
  var meta = document.querySelector('meta[name="theme-color"]');
  function syncThemeColor() {
    if (!meta) return;
    var theme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    meta.setAttribute('content', themeColors[theme]);
  }
  syncThemeColor();
  new MutationObserver(syncThemeColor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {
      /* Installation still works on browsers that offer it without a service worker. */
    });
  });
})();

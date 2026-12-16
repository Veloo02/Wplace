// Steve Marble: runs at document-start (before wplace creates its map) and catches the maplibre
// map instance while it is constructed: maplibre assigns this._canvasContainer / this._controlPositions
// in its constructor, which hits a temporary setter on Object.prototype. The map is stored as
// window.bmmap (used to fly to pixels and to reload tiles). The traps are removed right after.
// It is installed in the page in several ways, because userscript managers run scripts in
// different worlds (page, sandbox with unsafeWindow, Firefox Xray). The first one that works wins.
(function () {
  var trap = function () {
    // the real page window (a sandboxed "window" can be a proxy that does not reach the page)
    var W = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    if (W.__steveMapTrap) return;
    W.__steveMapTrap = true;
    var names = ['_canvasContainer', '_controlPositions'];
    function remove() {
      names.forEach(function (n) {
        try {
          var d = Object.getOwnPropertyDescriptor(Object.prototype, n);
          if (d && d.set && d.set.__steve) delete Object.prototype[n];
        } catch (e) {}
      });
    }
    names.forEach(function (n) {
      var setter = function (v) {
        Object.defineProperty(this, n, { value: v, writable: true, configurable: true, enumerable: true });
        try {
          if (!W.bmmap && typeof this.flyTo === 'function' && typeof this.getStyle === 'function') {
            W.bmmap = this;
            remove();
          }
        } catch (e) {}
      };
      setter.__steve = true;
      try {
        Object.defineProperty(Object.prototype, n, { configurable: true, enumerable: false, set: setter, get: function () { return undefined; } });
      } catch (e) {}
    });
    setTimeout(remove, 90000);
  };

  var pageWindow = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;

  // 1) Same JS world as the page: install directly
  if (pageWindow === window || (pageWindow.Object && pageWindow.Object === Object)) {
    try { trap(); } catch (e) {}
    return;
  }

  // 2) Inject a <script> into the page (needs the root element; at document-start it can be missing)
  var injected = false;
  function inject() {
    if (injected) return true;
    var root = document.head || document.documentElement;
    if (!root) return false;
    try {
      var s = document.createElement('script');
      s.textContent = '(' + trap + ')();';
      root.appendChild(s);
      s.remove();
      injected = true;
    } catch (e) {}
    return true;
  }
  if (!inject()) {
    try {
      var mo = new MutationObserver(function () { if (inject()) mo.disconnect(); });
      mo.observe(document, { childList: true, subtree: true });
    } catch (e) {}
  }
})();

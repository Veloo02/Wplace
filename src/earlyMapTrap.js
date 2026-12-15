// Steve Marble: runs at document-start (before wplace creates its map) and catches the maplibre
// map instance while it is constructed: maplibre assigns this._canvasContainer / this._controlPositions
// in its constructor, which hits a temporary setter on Object.prototype. The map is stored as
// window.bmmap (used to fly to pixels and to reload tiles). The traps are removed right after.
// The old way (searching wplace's internal Map registry) no longer works with the current wplace build.
(function () {
  var trap = function () {
    if (window.__steveMapTrap) return;
    window.__steveMapTrap = true;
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
          if (!window.bmmap && typeof this.flyTo === 'function' && typeof this.getStyle === 'function') {
            window.bmmap = this;
            remove();
          }
        } catch (e) {}
      };
      setter.__steve = true;
      try {
        Object.defineProperty(Object.prototype, n, { configurable: true, enumerable: false, set: setter, get: function () { return undefined; } });
      } catch (e) {}
    });
    setTimeout(remove, 60000);
  };
  // Same JS world as the page (no sandbox): install directly. Otherwise inject it into the page.
  var pageWindow = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
  if (pageWindow === window) { trap(); return; }
  try {
    var s = document.createElement('script');
    s.textContent = '(' + trap + ')();';
    (document.head || document.documentElement).appendChild(s);
    s.remove();
  } catch (e) {}
})();

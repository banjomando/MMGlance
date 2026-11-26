// Plain (non-module) script, loaded before main.js. Shows load/eval errors on
// screen, because the phone has no console. A file, not inline, because the
// phone app's web view can block inline scripts.
// Plain script: runs before any module. Shows load/eval errors on screen,
// because the phone has no console.
(function () {
  function put(msg) {
    try {
      var el = document.getElementById('diagLog');
      if (el) { el.textContent = (el.textContent === '(nothing yet)' ? '' : el.textContent + '\n') + msg; }
      var box = document.getElementById('diagBox'); if (box) box.open = true;
    } catch (e) {}
  }
  window.__diagPut = put;
  window.addEventListener('error', function (ev) {
    var t = ev && ev.target;
    put(t && t !== window && (t.src || t.href)
      ? 'LOAD FAILED: <' + t.tagName + '> ' + (t.src || t.href)
      : 'ERROR: ' + (ev && ev.message) + ' @ ' + (ev && ev.filename) + ':' + (ev && ev.lineno));
  }, true);
  window.addEventListener('unhandledrejection', function (ev) {
    var r = ev && ev.reason; put('REJECTED: ' + (r && r.message ? r.message : String(r)));
  });
  put('page script ran');
  setTimeout(function () {
    if (!window.__moduleRan) put('main.js did not run after 3s. Usual cause: vendor/gm-plugin-web-sdk.esm.js missing from the package, or a module script that the host blocked.');
  }, 3000);
})();

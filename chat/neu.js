/* "Neu"-Punkt: kleiner roter Punkt an neuen Funktionen, bis man sie einmal angetippt hat.
   Markierte Elemente: data-neu="id"  (Sammel-Punkt: data-neu-any="id1,id2").
   Neue Funktion = id in NEU eintragen + data-neu setzen. Nur lokal (sm_chat_neu). */
(function () {
  var NEU = ['rundgang', 'labor', 'album', 'meinalbum'], KEY = 'sm_chat_neu';
  function get() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } }
  function has(id) { return NEU.indexOf(id) >= 0 && !get()[id]; }
  function mark(id) { var s = get(); if (s[id]) return; s[id] = 1; try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {} refresh(); }
  var css = document.createElement('style');
  css.textContent = '.neu-dot{display:inline-block;width:.62em;height:.62em;min-width:8px;min-height:8px;border-radius:50%;background:#ff5d73;margin-left:.45em;vertical-align:middle;box-shadow:0 0 0 2px rgba(255,93,115,.25)}';
  document.head.appendChild(css);
  function refresh() {
    [].forEach.call(document.querySelectorAll('[data-neu],[data-neu-any]'), function (e) {
      var on = e.hasAttribute('data-neu') ? has(e.getAttribute('data-neu')) : e.getAttribute('data-neu-any').split(',').some(has);
      var h = e.querySelector('[data-neu-dot]') || e, d = h.querySelector(':scope > .neu-dot');
      if (on && !d) { d = document.createElement('i'); d.className = 'neu-dot'; d.setAttribute('role', 'img'); d.setAttribute('aria-label', 'Neu'); h.appendChild(d); }
      else if (!on && d) d.remove();
    });
  }
  document.addEventListener('click', function (ev) {
    var e = ev.target.closest && ev.target.closest('[data-neu]'); if (e) mark(e.getAttribute('data-neu'));
  }, true);
  window.SMNeu = { has: has, mark: mark, refresh: refresh };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refresh); else refresh();
  setInterval(refresh, 4000);
})();

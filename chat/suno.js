// Suno-Link → Song-ID. Langer Link (…/song/<ID>) oder reine ID: sofort. Kurzlink (suno.com/s/<code>): unser Server löst ihn auf
// (nur dieser feste Suno-Pfad, Ergebnis wird auf dem Gerät gemerkt).
(function () {
  var UU = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, SH = /suno\.com\/s\/([A-Za-z0-9]{6,32})/i, KEY = 'sm_chat_sunoid';
  var BASE = 'https://spotme-chat-obom.onrender.com/api';
  function cache() { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; } }
  function find(t) { var m = String(t || '').match(UU); return m ? m[0].toLowerCase() : ''; }
  function short(t) { var m = String(t || '').match(SH); return m ? m[1] : ''; }
  function resolve(t) {
    var id = find(t); if (id) return Promise.resolve(id);
    var c = short(t); if (!c) return Promise.resolve('');
    var k = cache(); if (k[c]) return Promise.resolve(k[c]);
    return fetch(BASE + '/messenger/suno/' + c).then(function (r) { return r.ok ? r.json() : {}; }).then(function (j) {
      var v = j && find(j.id); if (v) { try { var kk = cache(); kk[c] = v; localStorage.setItem(KEY, JSON.stringify(kk)); } catch (e) {} } return v || '';
    }).catch(function () { return ''; });
  }
  window.SunoId = { find: find, short: short, resolve: resolve };
})();

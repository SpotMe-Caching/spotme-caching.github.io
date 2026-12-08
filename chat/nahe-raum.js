// Nähe-Raum – Offline-Chat im selben WLAN/Hotspot (nur APK, Plugin SpotMeLocal).
// Isoliert: eigenes Overlay, kein localStorage, kein Server, kein Verlauf. Ohne Plugin passiert nichts.
(function () {
  'use strict';
  var P = null;
  try { P = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpotMeLocal; } catch (e) {}
  if (!P) return;

  var MAXLEN = 500, MIN_GAP = 400;
  var layer = null, me = '', mode = '', lastSend = 0, handles = [], peerList = [];
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function guard(p) { return Promise.resolve(p).catch(function (e) { note('⚠ ' + ((e && e.message) || e || 'Fehler')); }); }

  function css() {
    if ($('nrCss')) return;
    var s = el('style'); s.id = 'nrCss';
    s.textContent = '#nrLayer .nr-list{max-height:34vh;overflow:auto;margin:.4rem 0}' +
      '#nrLayer .nr-log{height:34vh;overflow:auto;background:#0e1319;border:1px solid #2a3340;border-radius:10px;padding:.5rem;margin:.5rem 0;font-size:.85rem}' +
      '#nrLayer .nr-m{margin:.2rem 0;word-break:break-word}#nrLayer .nr-m b{color:#ff9f00}#nrLayer .nr-s{color:#8a96a6;font-style:italic}' +
      '#nrLayer input{width:100%;box-sizing:border-box;padding:.6rem;border-radius:8px;border:1px solid #333;background:#0e1319;color:#e8edf5;margin:.25rem 0}' +
      '#nrLayer .nr-row{display:flex;gap:.4rem}#nrLayer .nr-row button{flex:0 0 auto;width:auto;margin-top:.25rem}' +
      '#nrLayer .nr-hint{font-size:.72rem;color:#8a96a6;margin-top:.6rem}#nrLayer .nr-card{max-width:420px}';
    document.head.appendChild(s);
  }

  function open() {
    if (layer) return;
    css();
    layer = el('div', 'overlay'); layer.id = 'nrLayer';
    layer.style.zIndex = 1200;
    layer.appendChild(el('div', 'overlay-card nr-card'));
    document.body.appendChild(layer);
    var pn = '';
    try { pn = (window.PROFILE && window.PROFILE.name) || ''; } catch (e) {}
    me = pn || 'Gast';
    start();
  }
  function card() { var c = layer.firstChild; while (c.firstChild) c.removeChild(c.firstChild); return c; }
  function hint(c) { c.appendChild(el('p', 'nr-hint', 'Nur im lokalen Netz · nichts geht ins Internet · nicht verschlüsselt · kein Verlauf – beim Schließen ist alles weg.')); }
  function btn(c, txt, cls, fn) { var b = el('button', cls, txt); b.type = 'button'; b.onclick = fn; c.appendChild(b); return b; }
  function nameField(c) {
    c.appendChild(el('label', '', 'Dein Name im Raum'));
    var i = el('input'); i.maxLength = 24; i.value = me; i.id = 'nrName';
    i.oninput = function () { me = i.value.trim().slice(0, 24) || 'Gast'; };
    c.appendChild(i);
  }

  function cleanup() {
    handles.forEach(function (h) { try { h.remove(); } catch (e) {} });
    handles = [];
    guard(P.stopDiscovery()); guard(P.stopHost()); guard(P.disconnect());
    mode = '';
  }
  function close() { cleanup(); if (layer) { layer.remove(); layer = null; } }

  function start() {
    cleanup();
    var c = card();
    c.appendChild(el('h2', '', '📶 Nähe-Raum'));
    c.appendChild(el('p', '', 'Chat ohne Internet: Ein Handy eröffnet einen Raum, die anderen im selben WLAN oder Hotspot treten bei.'));
    nameField(c);
    btn(c, 'Raum eröffnen', 'primary-btn', hostScreen);
    btn(c, 'Raum suchen', 'ghost-btn', searchScreen);
    btn(c, 'Schließen', 'ghost-btn', close);
    hint(c);
  }

  // ---- Chat-Ansicht (gemeinsam) ----
  var log, partsBox;
  function chatView(c) {
    log = el('div', 'nr-log'); c.appendChild(log);
    var row = el('div', 'nr-row');
    var i = el('input'); i.maxLength = MAXLEN; i.placeholder = 'Nachricht…'; i.id = 'nrMsg';
    var send = function () {
      var t = i.value.trim().slice(0, MAXLEN);
      var now = Date.now();
      if (!t || now - lastSend < MIN_GAP) return;
      lastSend = now; i.value = '';
      guard(P.send({ text: t, from: me })).then(function () { addMsg(me, t); });
    };
    i.onkeydown = function (e) { if (e.key === 'Enter') send(); };
    row.appendChild(i); btn(row, '➤', 'primary-btn', send);
    c.appendChild(row);
  }
  function addMsg(from, text) {
    if (!log) return;
    var d = el('div', 'nr-m'); d.appendChild(el('b', '', String(from || '?').slice(0, 24) + ': ')); d.appendChild(document.createTextNode(String(text || '').slice(0, MAXLEN)));
    log.appendChild(d); log.scrollTop = log.scrollHeight;
  }
  function note(t) {
    if (!log) return;
    log.appendChild(el('div', 'nr-m nr-s', t)); log.scrollTop = log.scrollHeight;
  }
  function listen(ev, fn) { P.addListener(ev, fn).then(function (h) { handles.push(h); }).catch(function () {}); }
  function onMessage(m) {
    if (!m) return;
    if (m.t === 'sys') note(String(m.text || '').slice(0, 200));
    else if (m.t === 'kicked') { note('Du wurdest aus dem Raum entfernt.'); mode = 'kicked'; }
    else if (m.t === 'm' || m.text) addMsg(m.from, m.text);
  }

  // ---- Host ----
  function hostScreen() {
    mode = 'host';
    var c = card();
    c.appendChild(el('h2', '', '📶 Dein Raum'));
    var info = el('p', 'nr-s', 'Raum wird eröffnet…'); c.appendChild(info);
    partsBox = el('div', 'nr-list'); c.appendChild(partsBox);
    chatView(c);
    btn(c, 'Raum schließen', 'ghost-btn', start);
    hint(c);
    listen('message', onMessage);
    listen('peers', function (p) { peerList = (p && p.list) || []; renderPeers(); });
    guard(P.startHost({ name: me + 's Raum', from: me })).then(function (s) {
      return P.getStatus();
    }).then(function (s) {
      if (!s) return;
      var ip = (s.ips && s.ips[0]) || '?';
      info.textContent = 'Offen. Falls jemand nicht automatisch findet: ' + ip + ' · Port ' + s.port;
      note('Raum offen. Warte auf Teilnehmer…');
    });
  }
  function renderPeers() {
    if (!partsBox) return;
    while (partsBox.firstChild) partsBox.removeChild(partsBox.firstChild);
    peerList.forEach(function (p) {
      var r = el('div', 'nr-row');
      var n = el('div', '', '👤 ' + String(p.name || 'Gast').slice(0, 24)); n.style.flex = '1';
      r.appendChild(n);
      btn(r, 'Rauswerfen', 'ghost-btn', function () { guard(P.kick({ id: p.id })); });
      partsBox.appendChild(r);
    });
  }

  // ---- Client ----
  function searchScreen() {
    mode = 'search';
    var c = card();
    c.appendChild(el('h2', '', '🔎 Räume in der Nähe'));
    var list = el('div', 'nr-list'); c.appendChild(list);
    var none = el('p', 'nr-s', 'Suche läuft…'); list.appendChild(none);
    var found = {};
    c.appendChild(el('label', '', 'Oder direkt eingeben (IP und Port)'));
    var row = el('div', 'nr-row');
    var ip = el('input'); ip.placeholder = '192.168.x.x'; ip.inputMode = 'decimal';
    var pt = el('input'); pt.placeholder = 'Port'; pt.inputMode = 'numeric'; pt.style.width = '30%';
    row.appendChild(ip); row.appendChild(pt); c.appendChild(row);
    btn(c, 'Verbinden', 'primary-btn', function () {
      var port = parseInt(pt.value, 10), host = ip.value.trim();
      if (!host || !(port > 0 && port < 65536)) return;
      join(host, port);
    });
    btn(c, 'Zurück', 'ghost-btn', start);
    hint(c);
    listen('hostFound', function (h) {
      if (!h || !h.host || found[h.host + ':' + h.port]) return;
      found[h.host + ':' + h.port] = 1;
      if (none.parentNode) none.remove();
      btn(list, '📶 ' + String(h.name || 'Raum').slice(0, 40), 'link-btn', function () { join(h.host, h.port); });
    });
    listen('hostLost', function () {});
    guard(P.startDiscovery());
  }
  function join(host, port) {
    guard(P.stopDiscovery());
    guard(P.connect({ host: host, port: port, name: me })).then(function (r) {
      if (!r) { searchScreen(); return; }
      mode = 'client';
      var c = card();
      c.appendChild(el('h2', '', '💬 Raum'));
      chatView(c);
      btn(c, 'Verlassen', 'ghost-btn', start);
      hint(c);
      listen('message', onMessage);
      listen('disconnected', function () { if (mode === 'client' || mode === 'kicked') { note('Verbindung beendet.'); mode = ''; } });
    });
  }

  // ---- Einstieg im Hub (nur wenn Plugin da) ----
  function mount() {
    var anchor = $('apkBox'); if (!anchor || $('nrBox')) return;
    var b = el('div'); b.id = 'nrBox';
    b.appendChild(el('div', 'hub-h', '📶 Nähe-Raum (ohne Internet)'));
    b.appendChild(el('p', 'hub-note', 'Spontan chatten im selben WLAN oder Hotspot – ohne Server, ohne Konto, ohne Verlauf.'));
    var o = el('button', 'link-btn', 'Nähe-Raum öffnen'); o.type = 'button'; o.onclick = open;
    b.appendChild(o);
    anchor.parentNode.insertBefore(b, anchor);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
  window.addEventListener('pagehide', function () { if (layer) cleanup(); });
})();

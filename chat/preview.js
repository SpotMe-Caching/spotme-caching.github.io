/* Preview-Schicht (Labor-Schalter → echte App)
   Liest die Schalter aus dem Labor (sm_chat_labor_flags) und legt, wenn an, das Universum
   und die Fokus-Ansicht als Overlay über den normalen Messenger – mit echten Daten.
   Nichts am bestehenden Speicher wird verändert: nur lesen, Senden läuft über das normale sendMessage().
   Schalter aus = diese Datei tut nichts. */
(function () {
  'use strict';
  function flags() { try { return JSON.parse(localStorage.getItem('sm_chat_labor_flags') || '{}') || {}; } catch (e) { return {}; } }
  var F = flags();

  // ── Schalter im Hub (Aussehen) – dieselben Schalter wie im Labor ──────────
  function hubSwitches() {
    var pane = document.querySelector('#settingsLayer [data-pane="look"]');
    if (!pane || document.getElementById('pvBox')) return;
    var d = document.createElement('div');
    d.id = 'pvBox';
    d.innerHTML = '<h2 style="margin-top:1.2rem">🧪 Vorschau</h2><p class="hub-sub">Neue Ansichten mit deinen echten Daten. Zum Testen.</p>' +
      '<label class="comic-row"><input type="checkbox" id="pvUni"> 🌌 Universum als Startseite</label>' +
      '<label class="comic-row"><input type="checkbox" id="pvFok"> 🎬 Fokus-Ansicht im Chat</label>' +
      '<label class="comic-row"><input type="checkbox" id="pvPla"> 🪐 Planeten-System (Demo-Daten)</label>' +
      '<p class="hub-sub" id="pvMsg" role="status">Die Seite lädt nach dem Umschalten neu.</p>';
    pane.appendChild(d);
    var u = d.querySelector('#pvUni'), f = d.querySelector('#pvFok'), pl = d.querySelector('#pvPla');
    u.checked = !!F.universum; f.checked = !!F.fokus; pl.checked = !!F.planet;
    function save() {
      var o = flags(); o.universum = u.checked; o.fokus = f.checked; o.planet = pl.checked;
      try { localStorage.setItem('sm_chat_labor_flags', JSON.stringify(o)); } catch (e) {}
      try { sessionStorage.removeItem('sm_live_started'); } catch (e) {}
      d.querySelector('#pvMsg').textContent = 'Wird neu geladen …';
      setTimeout(function () { location.reload(); }, 500);
    }
    u.onchange = save; f.onchange = save; pl.onchange = save;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hubSwitches); else hubSwitches();

  // ── Feedback (für alle, unabhängig von den Schaltern) ─────────────
  var FB_HANDLE = 'DragonsChain';
  function fbReady() { return typeof CODE !== 'undefined' && CODE && typeof getContacts === 'function' && typeof openChat === 'function' && typeof sendMessage === 'function'; }
  async function fbSend(o) {
    if (!fbReady()) return { ok: false, err: 'Die App ist noch nicht bereit – kurz warten und nochmal.' };
    var code = '', name = FB_HANDLE;
    try { var cc = JSON.parse(localStorage.getItem('sm_chat_fb_code') || 'null'); if (cc && cc.code) code = cc.code; } catch (e) {}
    if (!code) {
      try {
        var r = await tfetch(API + '/messenger/handle/' + encodeURIComponent(FB_HANDLE));
        if (!r.ok) return { ok: false, err: r.status === 404 ? 'Handle @' + FB_HANDLE + ' nicht gefunden.' : 'Server gerade nicht erreichbar.' };
        var j = await r.json(); code = j.code; name = j.name || FB_HANDLE;
        try { localStorage.setItem('sm_chat_fb_code', JSON.stringify({ code: code, name: name })); } catch (e) {}
      } catch (e) { return { ok: false, err: 'Keine Verbindung zum Server.' }; }
    }
    if (code === CODE) return { ok: true, self: true };
    var text = '🧭 Feedback' + (o.mood ? ' ' + o.mood : '') + (o.where ? ' · ' + o.where : '') + '\n' + o.text;
    var inp = document.getElementById('msgInput'), draft = inp ? inp.value : '';
    var prev = typeof CURRENT_ROOM !== 'undefined' ? CURRENT_ROOM : '', pc = typeof PARTNER_CODE !== 'undefined' ? PARTNER_CODE : '', pn = typeof PARTNER_NAME !== 'undefined' ? PARTNER_NAME : '';
    try {
      addContact(code, name);
      var room = [CODE, code].sort().join('-');
      if (prev !== room) await openChat(room, code, name);
      inp = document.getElementById('msgInput'); if (!inp) return { ok: false, err: 'Chat nicht verfügbar.' };
      inp.value = text; await sendMessage();
      // wieder dahin, wo die Person vorher war
      if (prev && prev !== room) await openChat(prev, pc, pn);
      else if (!prev) { try { goBackToList(); } catch (e) {} }
      var i2 = document.getElementById('msgInput'); if (i2 && prev && prev !== room) i2.value = draft;
      return { ok: true };
    } catch (e) { return { ok: false, err: 'Senden hat nicht geklappt.' }; }
  }
  window.SMFeedback = { send: fbSend };
  function loadWiz(cb) {
    if (window.Wiz) return cb();
    var s = document.createElement('script'); s.src = 'wizard.js'; s.onload = cb; document.head.appendChild(s);
  }
  function openFb(where) { loadWiz(function () { Wiz.page = where; Wiz.feedback({ where: where }); }); }
  function fbButtons() {
    var hdr = document.querySelector('#chatListScreen .chat-list-header');
    if (hdr && !document.getElementById('smFb')) {
      var b = document.createElement('button'); b.type = 'button'; b.id = 'smFb'; b.className = 'new-chat-btn'; b.textContent = '💬';
      b.title = 'Feedback geben'; b.setAttribute('aria-label', 'Feedback geben'); b.onclick = function () { openFb('Chat-Liste'); };
      hdr.insertBefore(b, hdr.querySelector('.new-chat-btn') || hdr.firstChild);
    }
    var pane = document.querySelector('#settingsLayer [data-pane="look"]');
    if (pane && !document.getElementById('smFbHub')) {
      var d = document.createElement('div'); d.id = 'smFbHub';
      d.innerHTML = '<h2 style="margin-top:1.2rem">💬 Feedback</h2><p class="hub-sub">Sag uns, was gefällt und was nicht. Geht als gekennzeichnete Nachricht an @' + FB_HANDLE + '.</p><button type="button" class="hub-btn" id="smFbHubBtn" style="width:100%">💬 Feedback schreiben</button>';
      pane.appendChild(d); d.querySelector('#smFbHubBtn').onclick = function () { openFb('Hub'); };
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fbButtons); else fbButtons();
  setTimeout(fbButtons, 1500); setTimeout(fbButtons, 4000);

  if (!F.universum && !F.fokus && !F.planet) return;

  var box = null, frame = null, kind = '';
  function ready() { return typeof CODE !== 'undefined' && CODE && typeof getContacts === 'function' && typeof loadRoomMessages === 'function'; }
  function roomOf(code) { return [CODE, code].sort().join('-'); }
  function day(ms) { return Math.max(0, Math.round(ms / 864e5)); }

  // ── Daten (nur lesen) ───────────────────────────────────────────────
  var RC = {}; // Cache pro Raum: unveränderte Räume werden nicht erneut entschlüsselt
  async function contacts() {
    if (!ready()) return [];
    var cs = getContacts(), meta = getMeta(), seen = typeof getSeen === 'function' ? getSeen() : {}, now = Date.now(), by = {}, k;
    Object.keys(cs).forEach(function (c) { by[c] = { code: c, name: cs[c], room: roomOf(c), n: 0, mine: 0, theirs: 0, first: 0, last: 0, unread: 0, act: 0 }; });
    for (var i = 0; i < localStorage.length; i++) {
      k = localStorage.key(i);
      if (!k || k.indexOf(CHAT_PREFIX) !== 0) continue;
      var room = k.slice(CHAT_PREFIX.length), codes = room.split('-');
      if (codes.indexOf(CODE) < 0) continue;
      var pc = codes.filter(function (x) { return x !== CODE; })[0];
      if (!pc) continue;
      var raw = localStorage.getItem(k) || '', ch = RC[room], msgs;
      if (ch && ch.raw === raw) msgs = ch.msgs; else { msgs = await loadRoomMessages(room); RC[room] = { raw: raw, msgs: msgs }; }
      if (!by[pc]) by[pc] = { code: pc, name: '', room: room, n: 0, mine: 0, theirs: 0, first: 0, last: 0, unread: 0, act: 0 };
      var o = by[pc]; o.room = room; o.n = msgs.length; var dset = {};
      msgs.forEach(function (m) {
        if (m.from === CODE) o.mine++; else { o.theirs++; if ((m.ts || 0) > (seen[room] || 0)) o.unread++; if (!o.name && m.fromName) o.name = m.fromName; }
        if (m.ts && (!o.first || m.ts < o.first)) o.first = m.ts;
        if (m.ts && m.ts > o.last) o.last = m.ts;
        if (m.ts) dset[Math.floor(m.ts / 864e5)] = 1;
      });
      o.act = Object.keys(dset).length;
    }
    return Object.keys(by).map(function (c) {
      var o = by[c], m = meta[c] || {};
      // Beziehungs-Kern (nur Zahlen, wächst nur): Universum bleibt, auch wenn Chats gelöscht wurden
      var kc = (typeof coreGet === 'function' && coreGet()[c]) || null;
      if (kc) { o.mine = Math.max(o.mine, kc.m || 0); o.theirs = Math.max(o.theirs, kc.t || 0); if (kc.f && (!o.first || kc.f < o.first)) o.first = kc.f; if ((kc.l || 0) > o.last) o.last = kc.l; o.n = Math.max(o.n, o.mine + o.theirs); o.act = Math.max(o.act, kc.a || 0); }
      var hi = Math.max(o.mine, o.theirs), lo = Math.min(o.mine, o.theirs);
      return {
        code: c, room: o.room, name: o.name || (typeof fmtId === 'function' ? fmtId(c) : c),
        d: o.first ? day(now - o.first) : 0,
        f: o.last ? day(now - o.last) : 60,
        r: hi ? lo / hi : 0,
        v: m.ver ? 1 : 0, req: m.req ? 1 : 0, gone: m.gone ? 1 : 0, unread: o.unread, n: o.n, a: o.act
      };
    }).filter(function (c) { return !c.gone; });
  }

  async function messages(room) {
    var arr = await loadRoomMessages(room), out = [];
    arr.forEach(function (m) {
      var me = m.from === CODE ? 1 : 0, t = (m.ts && lsGet('sm_chat_tshow') === '1') ? new Date(m.ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) : '', st = me ? (m.status === 'read' ? 2 : 1) : 0;
      if (m.kind === 'image') return out.push({ me: me, k: 'img', t: t, st: st, ts: m.ts });
      if (m.kind === 'voice') return out.push({ me: me, k: 'vox', x: '🎤', t: t, st: st, ts: m.ts });
      if (m.kind === 'egghint') return out.push({ me: me, k: 't', x: '🥚 Easter-Egg-Hinweis', t: t, st: st, ts: m.ts });
      var qq = null; try { var pq = typeof parseQuote === 'function' && parseQuote(m.text || ''); if (pq) { var au = pq.senderIsAuthor ? m.from : (m.from === CODE ? PARTNER_CODE : CODE); qq = { who: au === CODE ? 'Du' : (PARTNER_NAME || ''), x: pq.excerpt }; } } catch (e) {}
      var raw = typeof stripQuoteText === 'function' ? stripQuoteText(m.text || '') : String(m.text || ''), p = { text: raw, mood: 'speech' };
      try { if (typeof parseMood === 'function') p = parseMood(raw); } catch (e) {}
      out.push({ me: me, k: p.mood === 'wow' ? 'wow' : p.mood === 'question' ? 'q' : 't', x: p.text || raw, t: t, st: st, ts: m.ts, q: qq });
    });
    return out;
  }

  // ── Overlay ────────────────────────────────────────────────────────
  function mount() {
    if (box) return;
    box = document.createElement('div');
    box.id = 'smLive';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Universum und Fokus-Chat');
    box.style.cssText = 'position:fixed;left:0;right:0;top:0;bottom:0;z-index:500;background:#04060f;display:none';
    frame = document.createElement('iframe');
    frame.title = 'Universum';
    frame.style.cssText = 'width:100%;height:100%;border:0;background:#04060f;display:block';
    box.appendChild(frame);
    document.body.appendChild(box);
  }
  // Fokus-Ansicht: nur den Nachrichtenbereich überdecken – die echte Eingabeleiste (Voice, Anhang, Stimmung …) bleibt sichtbar und bedienbar
  var fitT = 0;
  function fit() {
    if (!box || box.style.display === 'none') return;
    var bottom = 0;
    if (kind === 'fokus') {
      var det = document.getElementById('chatDetailScreen'), msgs = document.getElementById('messages'), top = innerHeight;
      if (det && msgs) {
        for (var n = msgs.nextElementSibling; n; n = n.nextElementSibling) {
          var cs = getComputedStyle(n);
          if (cs.display === 'none' || cs.position === 'fixed' || cs.position === 'absolute' || !n.offsetHeight) continue;
          var r = n.getBoundingClientRect(); if (r.height > 0 && r.top < top) top = r.top;
        }
      }
      bottom = Math.max(0, Math.round(innerHeight - top));
      if (bottom > innerHeight * 0.6) bottom = 0;
    }
    var v = bottom + 'px';
    if (box.style.bottom !== v) box.style.bottom = v;
  }
  function show(what, opt) {
    mount(); opt = opt || {};
    var url = what === 'planet' ? 'planet.html?live=1' : what === 'album' ? 'album.html?live=1' : what === 'fokus'
      ? 'fokus.html?live=1&room=' + encodeURIComponent(opt.room) + '&c=' + encodeURIComponent(opt.name || '') + '&h=' + encodeURIComponent(opt.code || '')
      : 'universum.html?live=1' + (opt.star ? '&star=' + encodeURIComponent(opt.star) : '');
    // gleiche Seite schon offen → nicht neu laden (kein Flackern, kein Zustandsverlust)
    var same = box.style.display === 'block' && kind === what && frame.getAttribute('data-u') === url;
    kind = what;
    if (!same) { frame.setAttribute('data-u', url); frame.src = url; }
    box.style.display = 'block';
    fit(); clearInterval(fitT); fitT = setInterval(fit, 300);
    try { sessionStorage.setItem('sm_live_started', '1'); } catch (e) {}
  }
  function hide() { if (!box) return; frame.removeAttribute('data-u'); clearInterval(fitT); box.style.bottom = '0px'; box.style.display = 'none'; frame.src = 'about:blank'; kind = ''; }

  var SMAPI = {
    flags: function () { return flags(); },
    me: function () { return { code: typeof CODE !== 'undefined' ? CODE : '', name: (typeof PROFILE !== 'undefined' && PROFILE && PROFILE.name) || '' }; },
    contacts: contacts,
    messages: messages,
    roomOf: roomOf,
    planets: function () { show('planet'); },
    album: function () { show('album'); },
    universe: function (star) { show('universum', { star: star }); },
    chat: async function (code, name) {
      if (!ready()) return;
      var room = roomOf(code);
      await openChat(room, code, name || code);      // öffnet den echten Chat darunter (Verlauf wird gelesen/markiert wie sonst)
      if (flags().fokus) show('fokus', { room: room, name: name, code: code }); else hide();
    },
    realChat: async function (code, name) { hide(); if (code && ready()) await openChat(roomOf(code), code, name || code); },
    showReal: function () { hide(); },
    list: function () { hide(); try { if (typeof CURRENT_ROOM !== 'undefined' && CURRENT_ROOM) goBackToList(); } catch (e) {} },
    newChat: function () { hide(); try { showInviteShare(); } catch (e) { try { showNewChatLayer(); } catch (e2) {} } },
    // Senden läuft über die normale App-Funktion (Verschlüsselung, P2P/Server, Limits wie gewohnt)
    send: async function (code, name, text) {
      if (!ready() || !text) return false;
      var room = roomOf(code);
      if (typeof CURRENT_ROOM === 'undefined' || CURRENT_ROOM !== room) await openChat(room, code, name || code);
      var inp = document.getElementById('msgInput'); if (!inp) return false;
      inp.value = text; await sendMessage(); return true;
    },
    // Medien (Bild/Voice) laufen über die echten, schon entschlüsselten Elemente des normalen Chats
    media: function (ts) {
      var el = document.querySelector('#messages .message[data-ts="' + ts + '"]'); if (!el) return null;
      var g = el.querySelector('.img-gone'); if (g) return { gone: g.textContent };
      var im = el.querySelector('img.chat-img'); if (im) return { src: im.getAttribute('src') ? im.src : '', blur: im.classList.contains('blur') };
      var vx = el.querySelector('.vox'); if (vx) { var b = vx.querySelector('.vox-play'); return { vox: 1, ready: !!vx._url, icon: b ? b.textContent : '▶' }; }
      return null;
    },
    tap: function (ts) {
      var el = document.querySelector('#messages .message[data-ts="' + ts + '"]'); if (!el) return false;
      var b = el.querySelector('.vox-play') || el.querySelector('img.chat-img'); if (!b) return false;
      b.click(); return true;
    },
    // Antworten / Kopieren laufen über die echten Funktionen des normalen Chats
    reply: function (ts) { var el = document.querySelector('#messages .message[data-ts="' + ts + '"]'); if (!el) return false; startReplyTo(el); return true; },
    copy: function (ts) {
      var el = document.querySelector('#messages .message[data-ts="' + ts + '"]'); if (!el) return '';
      var c = el.querySelector('.cm-txt') ? el.querySelector('.cm-txt').cloneNode(true) : el.cloneNode(true);
      c.querySelectorAll('.qt,.msg-time,.img-tap').forEach(function (n) { n.remove(); });
      return String(c.textContent).trim();
    },
    unread: function () { return 0; },
    // Geschenkte Songs, die noch nicht entfernt wurden (neueste zuerst): [{code,name,title,ts}]
    gifts: function () {
      var out = [];
      try { var cs = getContacts(), m = getMeta(); Object.keys(m).forEach(function (c) { (m[c].gf || []).forEach(function (g) { out.push({ code: c, name: cs[c] || c, title: g.title, ts: g.ts || 0 }); }); }); } catch (e) {}
      return out.sort(function (a, b) { return b.ts - a.ts; });
    }
  };
  window.SMLive = SMAPI;

  // ── Einstiegspunkte ────────────────────────────────────────────────
  function btn(label, title, cls, fn) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.textContent = label; b.title = title; b.setAttribute('aria-label', title);
    b.onclick = fn; return b;
  }
  function addButtons() {
    var hdr = document.querySelector('#chatListScreen .chat-list-header');
    if (F.universum && hdr && !document.getElementById('smLiveUni')) {
      var u = btn('🌌', 'Dein Universum', 'new-chat-btn', function () { show('universum'); });
      u.id = 'smLiveUni';
      var ref = hdr.querySelector('.new-chat-btn'); hdr.insertBefore(u, ref || hdr.firstChild);
    }
    if (F.planet && hdr && !document.getElementById('smLivePla')) {
      var pb = btn('🪐', 'Planeten-System', 'new-chat-btn', function () { show('planet'); });
      pb.id = 'smLivePla'; hdr.insertBefore(pb, hdr.querySelector('.new-chat-btn') || hdr.firstChild);
    }
    var ch = document.querySelector('#chatDetailScreen .chat-header');
    if (F.fokus && ch && !document.getElementById('smLiveFok')) {
      var f = btn('🎬', 'Fokus-Ansicht', 'ver-btn', function () {
        if (typeof CURRENT_ROOM === 'undefined' || !CURRENT_ROOM) return;
        show('fokus', { room: CURRENT_ROOM, name: PARTNER_NAME, code: PARTNER_CODE });
      });
      f.id = 'smLiveFok';
      var back = ch.querySelector('.back-btn'); ch.insertBefore(f, back);
    }
  }
  function start() {
    addButtons();
    // Universum als Startseite: einmal pro Sitzung, nur wenn gerade kein Chat offen ist
    var tries = 0, t = setInterval(function () {
      tries++;
      if (ready()) {
        clearInterval(t);
        var seen = false; try { seen = sessionStorage.getItem('sm_live_started') === '1'; } catch (e) {}
        if (F.universum && !seen && !(typeof CURRENT_ROOM !== 'undefined' && CURRENT_ROOM) && document.getElementById('chatListScreen') && document.getElementById('chatListScreen').style.display !== 'none') show('universum');
      } else if (tries > 40) clearInterval(t);
    }, 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

/* Hub-Rundgang: führt nach Absicht ("Was möchtest du?") durch die Hub-Einstellungen.
   Kein Netzwerk. Fortschritt nur lokal (sm_chat_hubwiz). Karte blockiert nichts – man kann die Schalter direkt benutzen. */
(function () {
  var KEY = 'sm_chat_hubwiz';
  function st() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } }
  function put(o) { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) {} }
  function mark(k, v) { var s = st(); s[k] = v; put(s); }
  function $(s) { return document.querySelector(s); }
  function vis(s) { var e = $(s); return !!(e && e.offsetParent !== null); }
  function el(t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; }

  var css = '.hwz-card{position:fixed;left:50%;transform:translateX(-50%);bottom:max(12px,env(safe-area-inset-bottom));width:min(456px,calc(100vw - 20px));z-index:99990;box-sizing:border-box;background:#0f1726;color:#e8edf5;border:1px solid #22d3ee;border-radius:16px;padding:.85rem .95rem;box-shadow:0 8px 30px rgba(0,0,0,.6);font-family:var(--sans,system-ui,sans-serif)}' +
    '.hwz-card h3{margin:0 0 .3rem;font-size:1.02rem;color:#fff}.hwz-card p{margin:0 0 .6rem;font-size:.9rem;line-height:1.4}' +
    '.hwz-n{float:right;font-size:.75rem;color:#7a98aa}' +
    '.hwz-ch{display:flex;flex-direction:column;gap:.45rem;margin:.2rem 0 .6rem}' +
    '.hwz-card button{font:inherit;font-size:.92rem;font-weight:700;border-radius:12px;padding:.55rem .9rem;min-height:44px;border:1px solid rgba(255,255,255,.16);background:#131d36;color:#e8edf5;cursor:pointer}' +
    '.hwz-ch button{text-align:left}.hwz-ch small{display:block;font-weight:400;color:#9fb6c6;font-size:.78rem}' +
    '.hwz-card button.go{background:#0e7490;border-color:#22d3ee}' +
    '.hwz-card button:focus-visible{outline:2px solid #ffd45a;outline-offset:2px}' +
    '.hwz-r{display:flex;gap:.5rem;flex-wrap:wrap;justify-content:flex-end}' +
    '.hwz-hl{outline:3px solid #ffd45a!important;outline-offset:4px;border-radius:10px;transition:outline-color .3s}' +
    '.hub-body.hwz-pad{padding-bottom:15rem}';
  var sty = el('style'); sty.textContent = css; document.head.appendChild(sty);

  var card = null, hl = null;
  function clearHl() { if (hl) { hl.classList.remove('hwz-hl'); hl = null; } }
  function close() {
    clearHl(); if (card) { card.remove(); card = null; }
    var b = $('#settingsLayer .hub-body'); if (b) b.classList.remove('hwz-pad');
    document.removeEventListener('keydown', key, true);
  }
  function key(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }
  function mk(label) {
    close(); card = el('div', 'hwz-card'); card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', label || 'Hub-Rundgang'); card.tabIndex = -1;
    document.body.appendChild(card); document.addEventListener('keydown', key, true);
    var b = $('#settingsLayer .hub-body'); if (b) b.classList.add('hwz-pad');
    return card;
  }
  function btn(txt, cls, fn) { var b = el('button', cls || '', txt); b.type = 'button'; b.onclick = fn; return b; }

  var WAYS = [
    { k: 'daten', i: '🔒', t: 'Meine Daten schützen', s: 'Sicherung, „zuletzt online“, Lesesterne, Empfehlungen' },
    { k: 'zeigen', i: '🙂', t: 'Mich zeigen', s: 'Name, @Handle, Stimmung' },
    { k: 'look', i: '🎨', t: 'Aussehen und Töne', s: 'Comic-Blasen, Sound' },
    { k: 'note', i: '🔔', t: 'Benachrichtigungen', s: 'Neue Nachrichten melden' },
    { k: 'labor', i: '🧪', t: 'Neues ausprobieren', s: 'Das Testlabor' }
  ];

  function steps(k) {
    if (k === 'daten') return [
      { tab: 'safe', sel: '#bkLast', t: 'Sicherung', x: 'Deine Chats liegen nur auf diesem Gerät. Einmal sichern – dann sind sie bei Handywechsel oder Verlust nicht weg. Tippe unten auf „Sichern“.', sel2: '#bkLast + .copy-row' },
      { tab: 'ich', sel: '#seenToggle', t: '„Zuletzt online“', x: 'Aus = niemand sieht dich, du siehst auch niemanden. An = nur grob (heute / diese Woche / länger her), nie eine Uhrzeit, nur gegenseitig.' },
      { tab: 'ich', sel: '#rdToggle', t: 'Lesesterne', x: '⭐ = gelesen. Auch das gilt nur, wenn beide es an haben. Aus = niemand erfährt, ob du gelesen hast.' },
      { tab: 'ich', sel: '#recToggle', t: 'Weiterempfehlen', x: 'Darf dich ein EinStern-Freund an seine Freunde empfehlen? Die bekommen nur eine normale Anfrage – du entscheidest. Jederzeit abschaltbar.' }
    ];
    if (k === 'zeigen') return [
      { tab: 'ich', sel: '#setName', t: 'Dein Name', x: 'So sehen dich deine Kontakte. Ändern jederzeit möglich, die ID bleibt gleich.' },
      { tab: 'ich', sel: '#hdRow', t: 'Dein @Handle', x: 'Ein kurzer Name zum Weitergeben, z. B. @DeinName. Daraus wird dein Kurzlink. Ist er nur für EinStern-Freunde freischaltbar, steht das hier dabei.' },
      { tab: 'ich', sel: '#moodGrid', t: 'Deine Stimmung', x: 'Ein Smiley ersetzt den Buchstaben im Profilbild – sichtbar nur für Kontakte, die dir schon geantwortet haben. Wähle einen und tippe „Stimmung zeigen“.' }
    ];
    if (k === 'look') return [
      { tab: 'look', sel: '#comicToggle', t: 'Comic-Stil', x: 'Deine Nachrichten als Sprechblasen. Probier es aus – du siehst die Wirkung im Chat.' },
      { tab: 'look', sel: '#sndToggle', t: 'Töne', x: 'Kleine Sounds zu den Blasen. Standardmäßig leise.' },
      { tab: 'look', sel: '.snd-row', t: 'Lautstärke', x: 'Wähle leise, mittel oder laut und tippe „Testen“.' }
    ];
    if (k === 'note') {
      var a = [];
      if (vis('#bgBox') || $('#bgBox') && !$('#bgBox').classList.contains('hidden')) {
        a.push({ tab: 'conn', sel: '#bgToggle', t: 'Auch bei geschlossener App', x: 'Schalte das ein, damit neue Nachrichten gemeldet werden, wenn die App zu ist.' });
        a.push({ tab: 'conn', sel: '#bgBatt', t: 'Akku-Optimierung', x: 'Android beendet Apps gern im Hintergrund. Hier erlaubst du der App, weiterzulaufen – sonst kommen Meldungen verspätet.' });
      } else {
        a.push({ tab: 'conn', sel: '#instInfo', t: 'Benachrichtigungen', x: 'Meldungen bei geschlossenem Messenger gibt es in der Android-App. Unten auf dieser Seite („Zur App wechseln“) steht, wie du mit deinen Chats umziehst.' });
      }
      return a;
    }
    return [{ tab: 'ich', sel: '#hubLab', t: 'Testlabor', x: 'Hier siehst du, woran gerade gearbeitet wird. Probier Neues aus und schick Ideen oder Feedback direkt an @DragonsChain.', act: ['🧪 Labor öffnen', function () { location.href = 'labor.html'; }] }];
  }

  function choose() {
    var s = st(), c = mk('Was möchtest du?'), all = WAYS.every(function (w) { return s.done && s.done[w.k]; });
    c.appendChild(el('h3', '', 'Was möchtest du?'));
    c.appendChild(el('p', '', all ? 'Du hast alles durch. Bei Bedarf nochmal:' : 'Such dir aus, worum es geht – ich führe dich durch die passenden Einstellungen.'));
    var ch = el('div', 'hwz-ch');
    WAYS.forEach(function (w) {
      var b = btn('', '', function () { run(w.k); });
      b.appendChild(document.createTextNode(w.i + ' ' + w.t + (s.done && s.done[w.k] ? ' ✓' : '')));
      b.appendChild(el('small', '', w.s)); ch.appendChild(b);
    });
    c.appendChild(ch);
    var r = el('div', 'hwz-r'); r.appendChild(btn('Fertig', 'go', close)); c.appendChild(r);
    clearHl(); if (typeof hubTab === 'function') hubTab('ich');
  }

  function run(k) {
    var list = steps(k), i = 0;
    function show() {
      var S = list[i]; clearHl();
      try { hubTab(S.tab); } catch (e) {}
      var c = mk(S.t);
      var n = el('span', 'hwz-n', (i + 1) + ' / ' + list.length);
      c.appendChild(n); c.appendChild(el('h3', '', S.t)); c.appendChild(el('p', '', S.x));
      var r = el('div', 'hwz-r');
      r.appendChild(btn('Zurück', '', function () { if (i > 0) { i--; show(); } else choose(); }));
      if (S.act) r.appendChild(btn(S.act[0], '', S.act[1]));
      r.appendChild(btn(i === list.length - 1 ? 'Fertig' : 'Weiter', 'go', function () {
        if (i < list.length - 1) { i++; show(); }
        else { var s = st(); s.done = s.done || {}; s.done[k] = 1; put(s); choose(); }
      }));
      c.appendChild(r);
      var t = $(S.sel); if (t) {
        hl = t; t.classList.add('hwz-hl');
        setTimeout(function () { try { t.scrollIntoView({ block: 'center', behavior: 'auto' }); } catch (e) {} }, 30);
      }
      try { c.focus({ preventScroll: true }); } catch (e) {}
    }
    show();
  }

  window.hubWiz = function () { mark('seen', 1); choose(); };
  window.hubWizOffer = function () {
    if (st().seen || card) return;
    mark('seen', 1);
    var c = mk('Neu hier?');
    document.removeEventListener('keydown', key, true); document.addEventListener('keydown', key, true);
    var b = $('#settingsLayer .hub-body'); if (b) b.classList.remove('hwz-pad');
    c.appendChild(el('h3', '', '👋 Neu hier?'));
    c.appendChild(el('p', '', 'Ich zeige dir in einer Minute, wo du was einstellst – Datenschutz, Name, Aussehen, Benachrichtigungen. Jederzeit wieder im Hub unter „Ich“.'));
    var r = el('div', 'hwz-r');
    r.appendChild(btn('Nein danke', '', close));
    r.appendChild(btn('Rundgang starten', 'go', function () { close(); try { showSettings(); } catch (e) {} setTimeout(choose, 60); }));
    c.appendChild(r);
  };
})();

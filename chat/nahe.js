// EinStern · Nähe-Algorithmus (eine Quelle für Universum UND Geburtshelfer). Rechnet nur lokal, nur mit Zahlen.
// Idee: "Man hat nur eine Handvoll guter Freunde, der Rest sind Bekannte." → Position nach RANG in Ringen, nicht nach Einzelwert.
//   Rohwert (0..1) = (40 % Gegenseitigkeit·Tiefe + 35 % Beständigkeit + 25 % Tiefe) × (0,5 + 0,5 × Frische)
//   Tiefe = 1-exp(-n/25) (wenige Nachrichten = kleiner Wert), Beständigkeit = 1-exp(-aktiveTage/25), Frische = exp(-Tage/60)
//   Frische halbiert höchstens → alte Freunde behalten ihren Rang, solange niemand sie überholt.
//   Ringe: 5 enge Freunde · 10 gute Freunde · 35 Bekannte · Rest. Mindestwerte verhindern "Handvoll" bei zu wenig Substanz.
(function (g) {
  var RINGS = [
    { n: 'Enger Freund', cap: 5, min: .60, top: 1, bot: .78 },
    { n: 'Guter Freund', cap: 10, min: .42, top: .74, bot: .50 },
    { n: 'Bekannter', cap: 35, min: .20, top: .46, bot: .28 },
    { n: 'Kontakt', cap: 100, min: 0, top: .24, bot: .10 }
  ];
  function num(x, d) { return (typeof x === 'number' && isFinite(x)) ? x : d; }
  function raw(c) {
    var d = num(c.d, 0), n = num(c.n, null), a = num(c.a, null), r = num(c.r, 0), f = num(c.f, 60);
    if (n == null) n = Math.round(d * 1.5);                    // Testdaten ohne Zähler
    if (a == null) a = Math.min(d, Math.round(d * .35) + 1);
    var T = 1 - Math.exp(-n / 25), B = 1 - Math.exp(-a / 25), F = Math.exp(-f / 60), ge = r * (.4 + .6 * T);
    return (.40 * ge + .35 * B + .25 * T) * (.5 + .5 * F);
  }
  // list: Kontakte {d,n,a,r,f,req,...}; setzt _raw (Rohwert), _ring (0..3), _cl (Position/Nähe 0..1), _rk (Rang ab 1). Anfragen: .05
  function rate(list) {
    var real = [];
    list.forEach(function (c) { if (c.req) { c._raw = 0; c._ring = 3; c._cl = .05; c._rk = 0; } else { c._raw = raw(c); real.push(c); } });
    real.sort(function (a, b) { return b._raw - a._raw; });
    var start = [0, 5, 15, 50], used = [0, 0, 0, 0];
    real.forEach(function (c, i) {
      var byRank = i < 5 ? 0 : i < 15 ? 1 : i < 50 ? 2 : 3;
      var byRaw = c._raw >= RINGS[0].min ? 0 : c._raw >= RINGS[1].min ? 1 : c._raw >= RINGS[2].min ? 2 : 3;
      var k = Math.max(byRank, byRaw), R = RINGS[k], j = used[k]++;
      c._ring = k; c._rk = i + 1;
      c._cl = Math.max(.08, R.top - (R.top - R.bot) * Math.min(1, j / Math.max(1, R.cap - 1)));
    });
    return list;
  }

  // ── Die 12 Töne (EinStern-Stufen): Stufenwert = Summe der Ring-Gewichte, Schwellen wachsen. Alles lokal.
  //   Enger Freund 1,0 · Guter Freund 0,5 · Bekannter 0,15 · Kontakt/Anfrage 0 → Maximum ≈ 15 (5+5+5,25): Masse bringt nichts, nur Tiefe und Bestand.
  //   Ton kommt sofort dazu; ein Ton wird erst genommen, wenn der Wert 14 Tage klar (10 %) unter seiner Schwelle bleibt – dann einer pro 14 Tage.
  //   Ab Ton 12 („Der neue Weg") bleibt die Stufe für immer. Ganz am Anfang (und im äußersten Fall am Ende): „Stille im Universum".
  var WEIGHT = [1, .5, .15, 0], DROP_DAYS = 14, DROP_BUF = .9;
  var TONES = [
    { n: 'Der Wind', i: '🌬️', t: .3 }, { n: 'Das Licht', i: '🕯️', t: .8 }, { n: 'Das Kind', i: '🌱', t: 1.5 }, { n: 'Das Eis', i: '❄️', t: 2.5 },
    { n: 'Die Sinne', i: '👁️', t: 3.5 }, { n: 'Der Dämon', i: '😈', t: 4.5 }, { n: 'Der Thron', i: '👑', t: 5.5 }, { n: 'Das Herz', i: '❤️', t: 6.5 },
    { n: 'Der schrille Ton', i: '⚡', t: 7.5 }, { n: 'Die Nacht', i: '🌙', t: 8.5 }, { n: 'Die Verdammnis', i: '🕳️', t: 9.5 }, { n: 'Der neue Weg', i: '🌅', t: 11 }
  ];
  TONES.forEach(function (x, k) { x.f = +(261.63 * Math.pow(2, k / 12)).toFixed(2); }); // C4 aufwärts, chromatisch (12 Halbtöne)
  var STILLE = { n: 'Stille im Universum', i: '🌌' };
  function wert(list) { var w = 0; list.forEach(function (c) { if (!c.req && c._ring != null) w += WEIGHT[c._ring] || 0; }); return w; }
  function target(w) { var k = 0; TONES.forEach(function (x, i) { if (w + 1e-9 >= x.t) k = i + 1; }); return k; }
  // st: {t:Ton 0..12, hi:Höchststand, ds:Zeit seit der Wert zu niedrig ist (ms)|0, perm:1 ab Ton 12, nw:neuer Ton (ungehört)|0}; gibt neuen Zustand zurück
  function stufe(w, st, now) {
    var o = { t: 0, hi: 0, ds: 0, perm: 0, nw: 0 }; if (st) for (var k in o) if (st[k] != null) o[k] = st[k];
    var tg = target(w), first = !st;
    if (o.perm) { o.t = 12; return o; }
    if (tg >= o.t) { if (tg > o.t && !first) o.nw = tg; o.t = tg; o.ds = 0; }
    else if (w >= TONES[o.t - 1].t * DROP_BUF) { o.ds = 0; }
    else if (!o.ds) { o.ds = now; }
    else if (now - o.ds >= DROP_DAYS * 864e5) { o.t--; o.ds = now; if (o.nw > o.t) o.nw = 0; }
    if (o.t > o.hi) o.hi = o.t;
    if (o.t >= 12) o.perm = 1;
    return o;
  }
  g.EinNahe = { rate: rate, raw: raw, RINGS: RINGS, TONES: TONES, STILLE: STILLE, wert: wert, target: target, stufe: stufe, DROP_DAYS: DROP_DAYS, name: function (c) { return c && c.req ? 'Anfrage' : RINGS[c && c._ring != null ? c._ring : 3].n; } };
})(window);

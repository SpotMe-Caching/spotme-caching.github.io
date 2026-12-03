// ── Easter Egg 🐉 Drachenfeuer: Logo im Hub 7× antippen ───────────────────────
// Gefundene Eier merkt sich sm_chat_egg_<name> (Grundlage für die spätere Easter-Egg-Seite im Hub).
function eggFound(name) { try { lsSet('sm_chat_egg_' + name, '1'); } catch (e) {} try { eggPubSoon(); eggLinkUpdate(); } catch (e) {} }
// ── 🥚 Eier-Lotse: Rang-Abzeichen am Profilbild + Hinweis-Karten (nur Kontakte, max. 3/Tag je Kontakt) ──
// Lokal: sm_chat_egg_<id>. Server bekommt nur die Anzahl (ab 3, sonst 0) und nur wenn sm_chat_eggshow nicht '0' ist.
const EGG_IC = { crack: '🥚', chick: '🐣', gold: '🐉' };
function eggCount() { let n = 0; try { for (const e of EGGS) if (lsGet('sm_chat_egg_' + e.id) === '1') n++; } catch (x) {} return n; }
function eggRankKind(n) { return n >= 7 ? 'gold' : n >= 5 ? 'chick' : n >= 3 ? 'crack' : ''; }
function eggBadgeEl(el, n) {
  if (!el) return; const k = eggRankKind(n || 0);
  el.className = (el.className.replace(/\b(hidden|ek-\w+)\b/g, '').trim() + (k ? ' ek-' + k : ' hidden')).trim();
  el.textContent = k ? EGG_IC[k] : '';
  el.title = k ? (k === 'gold' ? 'Goldener Lotse' : k === 'chick' ? 'Lotse Profi' : 'Eier-Lotse') : '';
}
function eggBadgeHdr() { eggBadgeEl(document.getElementById('eggBadge'), PARTNER_CODE ? (metaOf(PARTNER_CODE).e || 0) : 0); eggBtnUpdate(); }
function eggLinkUpdate() { const b = document.getElementById('eggLink'); if (b) { const n = eggCount(); b.innerHTML = '🥚 Eiersuche &amp; Eier-Lotse · ' + n + ' von ' + EGGS.length; } }
let _eggPubT = null;
function eggPubSoon() { clearTimeout(_eggPubT); _eggPubT = setTimeout(() => eggPublish(false), 4000); }
async function eggPublish(force) {
  try {
    if (!CODE || !TOKEN) return;
    const n = eggCount(), show = lsGet('sm_chat_eggshow') !== '0', pn = show && n >= 3 ? n : 0, fp = pn + '|' + (show ? 1 : 0);
    if (!force && lsGet('sm_chat_eggpub') === fp) return;
    if (!force && lsGet('sm_chat_eggpub') == null && pn === 0 && show) { lsSet('sm_chat_eggpub', fp); return; } // nie etwas gemeldet, nichts zu melden
    const r = await tfetch(`${API}/messenger/eggs`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...imgHdr() }, body: JSON.stringify({ n: pn, show }) }, 15000);
    if (r.ok) lsSet('sm_chat_eggpub', fp);
  } catch (e) {}
}
// Tageslimit je Kontakt: s = gesendet, r = empfangen (max. 3)
const EGG_DAY_MAX = 3;
function eggLim(code, key, inc) {
  let o = {}; try { o = JSON.parse(lsGet('sm_chat_egghints') || '{}') || {}; } catch (e) {}
  const day = new Date().toDateString(); let c = o[code];
  if (!c || c.d !== day) c = { d: day, s: 0, r: 0 };
  if (inc) { c[key]++; o[code] = c; for (const k of Object.keys(o)) if (o[k].d !== day) delete o[k]; lsSet('sm_chat_egghints', JSON.stringify(o)); }
  return c[key];
}
const EGG_H_RE = /^🥚\|H\|([a-z]{3,10})\|([0-2])$/;
function eggById(id) { return EGGS.find(e => e.id === id) || null; }
function eggHintHtml(m, isMine) {
  const e = eggById(m.egg), l = Math.max(0, Math.min(2, m.lvl | 0));
  if (!e) return '🥚 Easter Egg Hinweis';
  const who = isMine ? 'DEIN HINWEIS AN ' + (PARTNER_NAME || '').toUpperCase() : 'DEIN EASTER EGG HELFER · ' + (m.fromName || '');
  return `<div class="egg-card"><div class="egg-hd">🥚 ${escapeHtml(who)}</div><div class="egg-bd">${e.ic} ${escapeHtml(e.h[l])}</div><div class="egg-lv">${escapeHtml(LEVEL_NAMES[l])}</div></div>`;
}
async function receiveEggHint(m, room) {
  const mm = String(m.message).match(EGG_H_RE); if (!mm || !eggById(mm[1])) return false;
  const from = m.sender_code, mt = metaOf(from);
  if (!getContacts()[from] || mt.req || getClosedByMe()[from]) return false;
  if (lsGet('sm_chat_egghints_off') === '1') return false;
  if (eggLim(from, 'r') >= EGG_DAY_MAX) return false;
  setMeta(from, { heard: true, paused: false, out: 0 });
  const msgs = await loadRoomMessages(room);
  if (msgs.some(x => x.sid === m.id)) return false;
  eggLim(from, 'r', true);
  msgs.push({ from, fromName: m.sender_name, kind: 'egghint', egg: mm[1], lvl: +mm[2], text: '🥚 Easter Egg Hinweis', sid: m.id, ts: new Date(m.created_at).getTime() });
  await saveRoomMessages(room, msgs);
  return true;
}
function eggBtnUpdate() {
  const b = document.getElementById('eggBtn'); if (!b) return;
  const mt = PARTNER_CODE ? metaOf(PARTNER_CODE) : {};
  const ok = !!PARTNER_CODE && eggCount() >= 3 && !!getContacts()[PARTNER_CODE] && !mt.req && !mt.paused && !mt.gone && mt.heard && !getClosedByMe()[PARTNER_CODE];
  b.classList.toggle('hidden', !ok);
}
let EGG_SEL = null, EGG_LVL = 0;
function openEggHelp() {
  if (!PARTNER_CODE) return;
  let el = document.getElementById('eggModal'); if (!el) { el = document.createElement('div'); el.id = 'eggModal'; el.className = 'egg-modal'; document.body.appendChild(el); el.addEventListener('click', eggModalClick); }
  EGG_SEL = null; EGG_LVL = 0; eggModalRender(); el.classList.remove('hidden');
}
function eggModalRender() {
  const el = document.getElementById('eggModal'); if (!el) return;
  const left = EGG_DAY_MAX - eggLim(PARTNER_CODE, 's'), e = eggById(EGG_SEL);
  el.innerHTML = `<div class="egg-sheet"><h3>🥚 Dein Easter Egg Helfer</h3>
    <p class="egg-sub">Hinweis für ${escapeHtml(PARTNER_NAME || '')}. Heute noch ${left} von ${EGG_DAY_MAX}.</p>
    <div class="egg-grid">${EGGS.map(x => `<button type="button" data-egg="${x.id}" class="${x.id === EGG_SEL ? 'on' : ''}">${x.ic}<small>${escapeHtml(x.name)}</small></button>`).join('')}</div>
    <div class="egg-seg">${LEVEL_NAMES.map((l, i) => `<button type="button" data-lvl="${i}" class="${i === EGG_LVL ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${e ? `<div class="egg-card"><div class="egg-hd">🥚 VORSCHAU</div><div class="egg-bd">${e.ic} ${escapeHtml(e.h[EGG_LVL])}</div></div>` : '<p class="egg-sub">Wähle ein Ei.</p>'}
    <div class="egg-act"><button type="button" data-act="close">Abbrechen</button><button type="button" data-act="send" class="go"${e && left > 0 ? '' : ' disabled'}>Senden</button></div></div>`;
}
async function eggModalClick(ev) {
  const t = ev.target, el = document.getElementById('eggModal');
  if (t === el) { el.classList.add('hidden'); return; }
  const b = t.closest && t.closest('button'); if (!b) return;
  if (b.dataset.egg) { EGG_SEL = b.dataset.egg; eggModalRender(); }
  else if (b.dataset.lvl) { EGG_LVL = +b.dataset.lvl; eggModalRender(); }
  else if (b.dataset.act === 'close') el.classList.add('hidden');
  else if (b.dataset.act === 'send') { b.disabled = true; const ok = await sendEggHint(EGG_SEL, EGG_LVL); if (ok) el.classList.add('hidden'); else eggModalRender(); }
}
async function sendEggHint(egg, lvl) {
  const partner = PARTNER_CODE, room = CURRENT_ROOM;
  if (!partner || !room || !eggById(egg) || eggCount() < 3) return false;
  if (eggLim(partner, 's') >= EGG_DAY_MAX) { toastMsg('Heute schon 3 Hinweise an diesen Kontakt'); return false; }
  const ok = await sendCtrl(partner, '🥚|H|' + egg + '|' + lvl);
  if (!ok) { toastMsg('Hinweis nicht gesendet – bitte später erneut'); return false; }
  eggLim(partner, 's', true);
  const msgs = await loadRoomMessages(room);
  msgs.push({ from: CODE, fromName: PROFILE?.name || CODE, kind: 'egghint', egg, lvl, text: '🥚 Easter Egg Hinweis', ts: Date.now(), status: 'sent' });
  await saveRoomMessages(room, msgs);
  if (room === CURRENT_ROOM) await renderMessages(true);
  renderChatList();
  return true;
}
async function eggRefreshAll() {
  try { for (const code of Object.keys(getContacts())) { await refreshPartnerHandle(code); } renderChatList(); } catch (e) {}
}
// ── Easter Egg: Nachteule ────────────────────────────────────────────────────
// Nur eigene Uhr (0:00–4:59). Es wird nie die Uhrzeit des Partners verraten oder gesendet:
// "Beide nachts" = beide Nachrichten tragen auf MEINER Uhr eine Nachtzeit.
const owlNight = (t) => new Date(t == null ? Date.now() : t).getHours() < 5;
function owlBadge() {
  const b = document.getElementById('owlBadge'); if (!b) return;
  b.classList.toggle('hidden', !owlNight());
}
function owlCheck(msgs) {
  owlBadge();
  if (!CURRENT_ROOM || document.hidden || !owlNight()) return;
  const now = Date.now(), recent = msgs.filter(m => now - m.ts < 20 * 60000 && owlNight(m.ts));
  if (!recent.some(m => m.from === CODE) || !recent.some(m => m.from !== CODE)) return;
  const key = 'sm_chat_owl_' + CURRENT_ROOM, nk = new Date(now - 5 * 3600000).toDateString();
  if (lsGet(key) === nk) return;
  lsSet(key, nk); eggFound('owl');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { toastMsg('🦉🦉 Zwei Nachteulen im Chat!'); return; }
  const fx = document.createElement('div'); fx.className = 'owl-fx'; fx.setAttribute('aria-hidden', 'true');
  fx.innerHTML = '<span class="o1">🦉</span><span class="o2">🦉</span>' + [0,1,2,3,4,5].map(i => `<i style="--i:${i}">✨</i>`).join('');
  document.body.appendChild(fx); toastMsg('🦉🦉 Zwei Nachteulen im Chat!');
  setTimeout(() => fx.remove(), 4200);
}
function dragonFire(noLogo) {
  eggFound('dragon');
  const logo = noLogo ? null : document.getElementById('hubLogo');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { toastMsg('🐉 Du hast den Drachen geweckt! (Animationen sind aus)'); return; }
  try { playMood('wow', 'in'); } catch (e) {}
  if (logo) { logo.classList.remove('glow'); void logo.offsetWidth; logo.classList.add('glow'); setTimeout(() => logo.classList.remove('glow'), 2600); }
  const fx = document.createElement('div'); fx.className = 'dragon-fx'; fx.setAttribute('aria-hidden', 'true');
  let h = '';
  for (let i = 9; i >= 1; i--) h += `<span class="df-fire" style="animation-delay:${(i * 0.085).toFixed(3)}s;font-size:${(26 + (9 - i) * 2)}px">🔥</span>`;
  h += '<span class="df-dragon">🐉</span>';
  fx.innerHTML = h; document.body.appendChild(fx);
  toastMsg('🐉 Du hast den Drachen geweckt!');
  setTimeout(() => fx.remove(), 3600);
}
(function initDragonEgg() {
  let n = 0, last = 0;
  document.addEventListener('click', (e) => {
    if (!e.target || e.target.id !== 'hubLogo') return;
    const now = Date.now(); n = now - last < 1200 ? n + 1 : 1; last = now;
    if (n >= 7) { n = 0; dragonFire(); }
  });
})();
// ── Easter Egg 🌟 Sternbild: Doppeltipp auf die Kachel „✦ EinStern-Freunde“ im Hub → jeder besiegelte Kontakt ist ein Stern ──
const STAR_LEVELS = [[0, '🌑 Noch dunkel', 'Besiegle Kontakte (goldenes ✦) – jeder wird ein Stern.'], [1, '✨ Funke', ''], [3, '⭐ Sternbild', ''], [6, '🌟 Konstellation', ''], [10, '🌌 Galaxie', ''], [25, '🌀 Spiralgalaxie', ''], [50, '✨ Galaxienhaufen', ''], [100, '🪐 Universum', '']];
function starLevel(n) { let l = STAR_LEVELS[0]; STAR_LEVELS.forEach(x => { if (n >= x[0]) l = x; }); return l; }
function starPos(code) { let h = 2166136261; for (const ch of code) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return [12 + (h % 77), 18 + (((h >>> 8) % 61))]; }
function starMap() {
  eggFound('stars');
  const ct = getContacts(), mt = getMeta();
  const codes = Object.keys(ct).filter(c => mt[c] && mt[c].ver).sort();
  const lv = starLevel(codes.length), pts = codes.map(c => starPos(c));
  let svg = '';
  for (let i = 1; i < pts.length; i++) svg += `<line x1="${pts[i-1][0]}" y1="${pts[i-1][1]}" x2="${pts[i][0]}" y2="${pts[i][1]}" class="sg-line"/>`;
  const stars = codes.map((c, i) => `<div class="sg-star" style="left:${pts[i][0]}%;top:${pts[i][1]}%;--i:${i}">⭐<span>${escapeHtml(String(ct[c]))}</span></div>`).join('');
  const el = document.createElement('div'); el.className = 'sg-ov'; el.id = 'starOv';
  el.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${svg}</svg>${stars}<div class="sg-title"><b>${lv[1]}</b><div>${codes.length} EinStern-Freund${codes.length === 1 ? '' : 'e'}</div>${lv[2] ? `<small>${lv[2]}</small>` : ''}<button class="sg-share" id="sgShare">🔗 Sternbild teilen</button><small>Tippen zum Schließen</small></div>`;
  el.addEventListener('click', () => el.remove());
  el.querySelector('#sgShare').addEventListener('click', (ev) => { ev.stopPropagation(); shareStars(codes.length); });
  document.body.appendChild(el);
}
async function shareStars(n) {
  await ensureHD();
  if (!HD || !HD.handle) { toastMsg('Zum Teilen brauchst du einen @Handle (Hub → Ich, ab ' + ((HD && HD.min) || 3) + ' EinStern-Freunde).'); return; }
  const url = `${API.replace(/\/api\/?$/, '')}/s/${HD.handle}?stern=${n}`;
  const text = n ? `Mein Sternbild im Spot-Chat: ${n} ${n === 1 ? 'Stern' : 'Sterne'} ⭐ – schreib mir: @${HD.handle}` : `Mein Sternbild im Spot-Chat beginnt gerade – schreib mir: @${HD.handle}`;
  await shareOut({ title: 'Mein Sternbild', text, url });
}
(function initStarEgg() {
  let last = 0;
  document.addEventListener('click', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('.hub-tile') : null; if (!t || !t.querySelector('#tVer')) return;
    const now = Date.now(); if (now - last < 600) { last = 0; starMap(); } else last = now;
  });
})();
// ── Easter Egg 🫨 Schütteln: Handy im offenen Chat schütteln → die Blasen purzeln durcheinander ──
const SHAKE = { on: false, last: null, hits: [], cool: 0, permAsked: false };
function shakeMotion(e) {
  const a = e.accelerationIncludingGravity; if (!a || a.x == null) return;
  const cur = [a.x, a.y, a.z || 0], l = SHAKE.last; SHAKE.last = cur; if (!l) return;
  const d = Math.hypot(cur[0] - l[0], cur[1] - l[1], cur[2] - l[2]), now = Date.now();
  if (d > 16) { SHAKE.hits.push(now); SHAKE.hits = SHAKE.hits.filter(x => now - x < 900); }
  if (SHAKE.hits.length >= 4 && now > SHAKE.cool) { SHAKE.hits = []; SHAKE.cool = now + 5000; shakeBubbles(); }
}
function shakeBubbles() {
  if (!CURRENT_ROOM) return;
  eggFound('shake');
  try { navigator.vibrate && navigator.vibrate([30, 40, 30]); } catch (e) {}
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { toastMsg('🫨 Hoppla! (Animationen sind aus)'); return; }
  try { playMood('scare', 'in'); } catch (e) {}
  const els = [...document.querySelectorAll('#messages .message')].slice(-40);
  els.forEach((el, i) => {
    const r = (n) => (Math.random() * 2 - 1) * n;
    el.style.setProperty('--sx', r(90).toFixed(0) + 'px'); el.style.setProperty('--sy', r(70).toFixed(0) + 'px'); el.style.setProperty('--sr', r(28).toFixed(0) + 'deg');
    el.style.setProperty('--sdl', (i % 5) * 0.04 + 's');
    el.classList.remove('shaken'); void el.offsetWidth; el.classList.add('shaken');
  });
  setTimeout(() => els.forEach(el => { el.classList.remove('shaken'); ['--sx', '--sy', '--sr', '--sdl'].forEach(k => el.style.removeProperty(k)); }), 2200);
  toastMsg('🫨 Hoppla!');
}
function shakeStart() {
  if (SHAKE.on || typeof DeviceMotionEvent === 'undefined') return;
  const go = () => { window.addEventListener('devicemotion', shakeMotion); SHAKE.on = true; };
  go(); // Android/Chrome: kein Dialog nötig (iOS liefert ohne Erlaubnis einfach keine Werte)
  if (typeof DeviceMotionEvent.requestPermission === 'function' && !SHAKE.permAsked) {
    // iOS: Erlaubnis lässt sich nur nach einer Berührung abfragen → beim ersten Tippen im Chat
    document.addEventListener('pointerdown', () => { SHAKE.permAsked = true; try { DeviceMotionEvent.requestPermission().then(s => { if (s === 'granted') go(); }).catch(() => {}); } catch (e) {} }, { once: true });
  }
}
function shakeStop() { window.removeEventListener('devicemotion', shakeMotion); SHAKE.on = false; SHAKE.last = null; SHAKE.hits = []; }
// ── Easter Egg 🤫 Geheimwörter: ganze Nachricht = "/schnee", "/stern", "/herz", "/drache" → Effekt bei beiden im offenen Chat ──
const WORD_FX = { '/schnee': ['❄️', 'snow'], '/stern': ['⭐', 'star'], '/herz': ['💗', 'heart'], '/drache': ['🐉', 'dragon'] };
function wordFxOf(text) {
  const w = parseMood(String(text || '')).text.trim().toLowerCase();
  return WORD_FX[w] ? w : null;
}
// Nur frische Nachrichten (< 2 min), nur einmal, nur im offenen Chat – gleiche Merkliste wie die Schneckenpost.
function wordFxPlay(m) {
  if (SNAIL_SEEN.has(m.ts)) return false;
  SNAIL_SEEN.add(m.ts); try { lsSet('sm_chat_snailseen', JSON.stringify([...SNAIL_SEEN].slice(-100))); } catch (e) {}
  return !!CURRENT_ROOM && !document.hidden && Date.now() - m.ts < 120000 && !matchMedia('(prefers-reduced-motion: reduce)').matches;
}
function wordFx(w) {
  eggFound('words'); eggFound('word_' + w.slice(1));
  if (w === '/drache') { dragonFire(true); return; }
  const [emo, kind] = WORD_FX[w], fx = document.createElement('div'); fx.className = 'wfx wfx-' + kind; fx.setAttribute('aria-hidden', 'true');
  const n = kind === 'star' ? 26 : kind === 'heart' ? 22 : 44; let h = '';
  for (let i = 0; i < n; i++) {
    const x = Math.random() * 100, d = kind === 'star' ? 1.6 + Math.random() : 4 + Math.random() * 3.5, dl = Math.random() * (kind === 'star' ? 3 : 3.2);
    const sz = kind === 'snow' ? 14 + Math.random() * 18 : kind === 'heart' ? 20 + Math.random() * 20 : 18 + Math.random() * 22;
    h += `<span style="--x:${x.toFixed(1)}%;--y:${(8 + Math.random() * 70).toFixed(1)}%;--d:${d.toFixed(2)}s;--dl:${dl.toFixed(2)}s;--sw:${((Math.random() * 2 - 1) * 60).toFixed(0)}px;--r:${((Math.random() * 2 - 1) * 200).toFixed(0)}deg;font-size:${sz.toFixed(0)}px">${kind === 'star' && i % 3 === 0 ? '✨' : emo}</span>`;
  }
  fx.innerHTML = h; document.body.appendChild(fx);
  setTimeout(() => fx.remove(), 7800);
}
// ── Easter Egg: Pusten = zurück zur Kontaktliste ─────────────────────────────
// Reine lokale Auswertung des Mikrofonpegels (Rauschen mit viel Tiefton, nicht stimmhaft); nichts wird aufgenommen/gesendet.
const BLOW = { ctx: null, stream: null, an: null, timer: null, hist: [], busy: false };
function blowFeatures(an, ctx, td, fd) {
  an.getFloatTimeDomainData(td); an.getFloatFrequencyData(fd);
  let s = 0; for (let i = 0; i < td.length; i++) s += td[i] * td[i];
  const rms = Math.sqrt(s / td.length), bw = ctx.sampleRate / an.fftSize;
  const pw = (i) => Math.pow(10, fd[i] / 10);
  const iLo = Math.max(1, Math.round(20 / bw)), iLow = Math.round(300 / bw), iMid = Math.round(1500 / bw), iHi = Math.min(fd.length - 1, Math.round(8000 / bw));
  let eLow = 0, eAll = 0; for (let i = iLo; i <= iHi; i++) { const p = pw(i); eAll += p; if (i <= iLow) eLow += p; }
  let ls = 0, am = 0, n = 0; for (let i = iLo; i <= iMid; i++) { const p = pw(i) + 1e-20; ls += Math.log(p); am += p; n++; }
  const flat = Math.exp(ls / n) / (am / n); // 1 = rauschartig, klein = Töne/Stimme
  return { rms, low: eAll > 0 ? eLow / eAll : 0, flat };
}
function blowIsBlow(f) { return f.rms > 0.025 && f.low > 0.3 && f.flat > 0.12; } // Schwellen ggf. am echten Handy nachjustieren
function blowTick() {
  if (!BLOW.an) return;
  const f = blowFeatures(BLOW.an, BLOW.ctx, BLOW.td, BLOW.fd);
  BLOW.hist.push(blowIsBlow(f)); if (BLOW.hist.length > 12) BLOW.hist.shift();
  window.__blowDbg = f;
  const hits = BLOW.hist.filter(Boolean).length;
  const fx = document.getElementById('blowFx'); if (fx) fx.style.opacity = hits >= 2 ? String(Math.min(1, hits / 6)) : '0';
  if (BLOW.hist.length >= 10 && hits >= 6) blowTrigger();
}
async function blowStart() {
  if (lsGet('sm_chat_blow') !== '1' || BLOW.ctx || BLOW.busy || !CURRENT_ROOM || document.hidden) return;
  BLOW.busy = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    if (!CURRENT_ROOM || lsGet('sm_chat_blow') !== '1') { stream.getTracks().forEach(t => t.stop()); return; }
    const Ctx = window.AudioContext || window.webkitAudioContext, ctx = new Ctx();
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const an = ctx.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0; an.minDecibels = -120;
    ctx.createMediaStreamSource(stream).connect(an);
    Object.assign(BLOW, { ctx, stream, an, hist: [], td: new Float32Array(an.fftSize), fd: new Float32Array(an.frequencyBinCount) });
    BLOW.timer = setInterval(blowTick, 50);
  } catch (e) { /* keine Berechtigung → still, Schalter im Hub bleibt */ }
  finally { BLOW.busy = false; }
}
function blowStop() {
  clearInterval(BLOW.timer); BLOW.timer = null;
  try { if (BLOW.stream) BLOW.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
  try { if (BLOW.ctx) BLOW.ctx.close(); } catch (e) {}
  BLOW.ctx = BLOW.stream = BLOW.an = null; BLOW.hist = [];
  const fx = document.getElementById('blowFx'); if (fx) fx.style.opacity = '0';
}
function blowTrigger() {
  blowStop();
  const scr = document.getElementById('chatDetailScreen'); if (!scr || !CURRENT_ROOM) return;
  eggFound('blow'); scr.classList.add('blown');
  setTimeout(() => { goBackToList(); scr.classList.remove('blown'); }, 650);
}
async function setBlow(on) {
  if (!on) { lsSet('sm_chat_blow', '0'); blowStop(); setMsg('Pusten aus'); return; }
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop());
    lsSet('sm_chat_blow', '1'); setMsg('💨 Pusten an – im offenen Chat einfach kurz ins Mikrofon pusten');
  } catch (e) {
    lsSet('sm_chat_blow', '0'); const bt = document.getElementById('blowToggle'); if (bt) bt.checked = false;
    setMsg('Mikrofon nicht erlaubt – Pusten bleibt aus');
  }
}
document.addEventListener('visibilitychange', () => { if (document.hidden) blowStop(); else if (CURRENT_ROOM) blowStart(); });
async function loadPartnerSeen(code) {
  const el = document.getElementById('hdSeen'); if (!el) return;
  el.classList.add('hidden'); el.textContent = '';
  if (lsGet('sm_chat_lastseen') !== '1' || !code) return;
  try {
    let c = SEEN_CACHE[code];
    if (!c || Date.now() - c.ts > 5 * 60 * 1000) {
      const r = await tfetch(`${API}/messenger/seen/${code}?code=${CODE}&token=${encodeURIComponent(TOKEN)}`, {}, 10000);
      if (!r.ok) return;
      c = SEEN_CACHE[code] = { ...(await r.json()), ts: Date.now() };
    }
    if (c.on && SEEN_TXT[c.bucket] && code === PARTNER_CODE) { el.textContent = SEEN_TXT[c.bucket]; el.classList.remove('hidden'); }
  } catch (e) {}
}
// ── Stimmungs-Smiley (ersetzt den Buchstaben im Profilbild; feste Auswahl, 24 h oder dauerhaft) ──
const SMILES = ['😀','😉','🤔','🤫','😴','🥳','😢','😡','😎','🥰','🤯','😇','🤗','😬','🙃','🤒'];
const MOOD_COLS = { gold: ['#f5b73b', '#ff9f00'], blau: ['#3b82f6', '#22d3ee'], gruen: ['#22c55e', '#86efac'], rosa: ['#ff4f7b', '#ff9fb5'], lila: ['#8b5cf6', '#c4b5fd'], rot: ['#ef4444', '#ff8a5b'], tuerkis: ['#14b8a6', '#5eead4'], grau: ['#64748b', '#94a3b8'] };
let MOODC = {}; try { MOODC = JSON.parse(lsGet('sm_chat_moodc') || '{}') || {}; } catch (e) { MOODC = {}; }
let MOODC_TS = 0, MOOD_PICK = { em: '', col: 'gold' };
function moodGrad(col) { const c = MOOD_COLS[col]; return c ? `linear-gradient(135deg,${c[0]},${c[1]})` : ''; }
function moodOf(code) { const m = MOODC[code]; return (m && SMILES.includes(m.em) && !(metaOf(code) || {}).gone) ? m : null; }
function avInner(code, name) { const m = moodOf(code); return m ? `<span class="mood-in">${m.em}</span>` : escapeHtml(((name || '?')[0] || '?').toUpperCase()); }
function avStyle(code) { const m = moodOf(code); return m ? ` style="background:${moodGrad(m.col)};padding:4px"` : ''; }
function moodAv(el, m, fallback) { if (!el) return; el.classList.toggle('mood', !!m); el.innerHTML = m ? `<span class="mood-in">${m.em}</span>` : fallback; el.style.background = m ? moodGrad(m.col) : ''; el.style.fontSize = ''; }
function setHeaderAv(code, name) {
  const el = document.getElementById('headerAvatar'); if (!el) return;
  const m = moodOf(code);
  moodAv(el, m, escapeHtml(((name || '?')[0] || '?').toUpperCase()));
}
function ownMood() {
  try { const m = JSON.parse(lsGet('sm_chat_mood') || 'null'); if (!m || !m.em) return null; if (m.until && Date.now() > m.until) { lsSet('sm_chat_mood', ''); return null; } return m; } catch (e) { return null; }
}
async function refreshMoods(force) {
  if (!CODE || !TOKEN || document.hidden) return;
  if (!force && Date.now() - MOODC_TS < 60 * 1000) return;
  MOODC_TS = Date.now();
  const codes = Object.keys(getContacts()); if (!codes.length) return;
  try {
    const r = await tfetch(`${API}/messenger/moods?codes=${codes.join(',')}`, { headers: { 'x-spotme-code': CODE, 'x-spotme-token': TOKEN } }, 10000);
    if (!r.ok) return;
    const j = await r.json(), a = JSON.stringify(MOODC), n = JSON.stringify(j);
    if (a === n) return;
    MOODC = j; lsSet('sm_chat_moodc', n);
    if (CURRENT_ROOM && PARTNER_CODE) setHeaderAv(PARTNER_CODE, PARTNER_NAME);
    else renderChatList();
  } catch (e) {}
}
setInterval(() => { if (!CURRENT_ROOM) refreshMoods().catch(() => {}); }, 2 * 60 * 1000);
function moodPreview() {
  const pv = document.getElementById('moodPrev'), nt = document.getElementById('moodNote'); if (!pv) return;
  const o = ownMood(), em = MOOD_PICK.em || (o && o.em) || '', col = MOOD_PICK.em ? MOOD_PICK.col : ((o && o.col) || MOOD_PICK.col);
  moodAv(pv, em ? { em, col } : null, escapeHtml(CODE ? (((PROFILE && PROFILE.name) || 'Ich')[0] || '?').toUpperCase() : '?'));
  if (nt) nt.textContent = o ? 'Aktiv: ' + o.em + (o.until ? ' · noch bis ' + new Date(o.until).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) + ' Uhr' : ' · dauerhaft') : 'Noch keine Stimmung – dein Profilbild zeigt den Buchstaben.';
}
function moodInit() {
  const g = document.getElementById('moodGrid'), c = document.getElementById('moodCols'); if (!g || !c) return;
  const o = ownMood(); if (o && !MOOD_PICK.em) MOOD_PICK = { em: o.em, col: o.col };
  g.innerHTML = SMILES.map(e => `<button type="button" class="${MOOD_PICK.em === e ? 'on' : ''}" data-em="${e}" aria-label="Stimmung ${e}">${e}</button>`).join('');
  c.innerHTML = Object.keys(MOOD_COLS).map(k => `<button type="button" class="${MOOD_PICK.col === k ? 'on' : ''}" data-col="${k}" aria-label="Farbe ${k}" style="background:${moodGrad(k)}"></button>`).join('');
  g.onclick = (ev) => { const b = ev.target.closest('[data-em]'); if (!b) return; MOOD_PICK.em = b.dataset.em; moodInit(); };
  c.onclick = (ev) => { const b = ev.target.closest('[data-col]'); if (!b) return; MOOD_PICK.col = b.dataset.col; moodInit(); };
  moodPreview();
}
async function moodPost(em, col, hours) {
  const r = await tfetch(`${API}/messenger/mood`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-spotme-code': CODE, 'x-spotme-token': TOKEN }, body: JSON.stringify({ em, col, hours }) }, 15000);
  if (!r.ok) throw new Error('mood ' + r.status);
  return r.json();
}
async function moodSave() {
  if (!MOOD_PICK.em) { setMsg('Erst einen Smiley wählen'); return; }
  const hours = (document.querySelector('input[name="moodDur"]:checked') || {}).value === '0' ? 0 : 24;
  try {
    const j = await moodPost(MOOD_PICK.em, MOOD_PICK.col, hours);
    lsSet('sm_chat_mood', JSON.stringify({ em: MOOD_PICK.em, col: MOOD_PICK.col, until: j.until || 0 }));
    moodPreview(); setMsg('✅ Stimmung ' + MOOD_PICK.em + ' wird deinen Kontakten gezeigt');
  } catch (e) { setMsg('Keine Verbindung – bitte später erneut versuchen'); }
}
async function moodClear() {
  try { await moodPost('', '', 0); lsSet('sm_chat_mood', ''); MOOD_PICK = { em: '', col: 'gold' }; moodInit(); setMsg('Stimmung entfernt – wieder der Buchstabe'); }
  catch (e) { setMsg('Keine Verbindung – bitte später erneut versuchen'); }
}
// @Handle des Kontakts vom Server holen (höchstens stündlich je Kontakt) – auch wenn er per ID hinzugefügt wurde
async function refreshPartnerHandle(code) {
  try {
    const mt = metaOf(code);
    if (Date.now() - (mt.hts || 0) < 3600 * 1000) return;
    const r = await tfetch(`${API}/profile/${code}?spot=messenger`, {}, 10000);
    if (!r.ok) return;
    const j = await r.json();
    setMeta(code, { h: j.handle || '', hts: Date.now(), e: Math.max(0, Math.min(7, parseInt(j.eggs, 10) || 0)) });
    if (PARTNER_CODE === code) { updateHeaderCode(); eggBadgeHdr(); }
  } catch (e) {}
}
function updateHeaderVer() {
  const b = document.getElementById('verBtn');
  const ver = !!(PARTNER_CODE && metaOf(PARTNER_CODE).ver);
  if (b) { b.classList.toggle('on', ver); b.title = ver ? 'Besiegelt' : 'Freundschaft besiegeln'; }
  const n = document.getElementById('headerName');
  if (n && PARTNER_NAME) n.innerHTML = escapeHtml(PARTNER_NAME) + (ver ? ' <span class="ver-tick">✦</span>' : '');
}
function toggleVerCard() {
  if (!PARTNER_CODE) return;
  const vp = vpOf(PARTNER_CODE);
  if (vp) { VC_OPEN = true; renderVerCard(); return; } // laufende Besiegelung bleibt sichtbar
  VC_OPEN = !VC_OPEN;
  setMeta(PARTNER_CODE, { vnote: '' });
  renderVerCard();
}
function renderVerCard() {
  const el = document.getElementById('verCard');
  if (!el) return;
  try { const sh = document.getElementById('sealHint'); if (sh && (VC_OPEN || vpOf(PARTNER_CODE))) sh.classList.add('hidden'); } catch (e) {}
  if (!PARTNER_CODE) { el.className = 'ver-card hidden'; return; }
  const m = metaOf(PARTNER_CODE), vp = m.vp, nm = escapeHtml(PARTNER_NAME || fmtId(PARTNER_CODE));
  let html = '';
  if (vp) {
    if (vp.st === 'asked') html = `<b>🔏 Besiegelung läuft</b><p>Deine Frage an ${nm}:<br><i>„${escapeHtml(vp.q)}“</i></p><p class="vc-wait">Warte auf die Antwort …</p><div class="vc-btns"><button class="vc-ghost" onclick="verCancel()">Abbrechen</button></div>`;
    else if (vp.st === 'ask-in') html = `<b>🔏 ${nm} möchte deine Freundschaft besiegeln</b><p>Die Frage lautet:<br><i>„${escapeHtml(vp.q)}“</i></p><input id="vcInput" maxlength="120" placeholder="Deine Antwort" autocomplete="off"><div class="vc-btns"><button onclick="verAnswer()">Antworten</button><button class="vc-ghost" onclick="verCancel()">Ablehnen</button></div>`;
    else if (vp.st === 'answered') html = `<b>🔏 Antwort gesendet</b><p>Du hast geantwortet: <i>„${escapeHtml(vp.a || '')}“</i></p><p class="vc-wait">Warte, bis ${nm} bestätigt …</p><div class="vc-btns"><button class="vc-ghost" onclick="verCancel()">Abbrechen</button></div>`;
    else if (vp.st === 'judge') html = `<b>🔏 ${nm} antwortet</b><p>Deine Frage: <i>„${escapeHtml(vp.q)}“</i><br>Antwort: <i>„${escapeHtml(vp.a || '')}“</i></p><p>Ist das die richtige Antwort?</p><div class="vc-btns"><button onclick="verJudge(true)">✦ Stimmt</button><button class="vc-no" onclick="verJudge(false)">✖ Stimmt nicht</button><button class="vc-ghost" onclick="verCancel()">Abbrechen</button></div>`;
  } else if (m.ver) {
    if (!VC_OPEN) { el.className = 'ver-card hidden'; return; }
    html = `<b>✦ EinStern-Freund</b><p>Du und ${nm} habt euch gegenseitig bestätigt. Das goldene ✦ bleibt am Namen.</p><p id="vcSafe" class="vc-wait">🔐 …</p><div class="vc-btns"><button onclick="recPick()">🤝 Kontakt empfehlen</button>${m.h ? `<button onclick="recLink()">🔗 Per Link empfehlen</button>` : ''}<button class="vc-ghost" onclick="keyResync()">🔑 Schlüssel abgleichen</button><button class="vc-ghost" onclick="verUnverify()">Besiegelung aufheben</button><button class="vc-ghost" onclick="toggleVerCard()">Schließen</button></div>`;
  } else {
    const note = { no: 'Die Antwort wurde nicht bestätigt – keine Besiegelung.', x: 'Die Besiegelung wurde abgebrochen.', un: 'Die Besiegelung wurde aufgehoben.' }[m.vnote || ''];
    if (!VC_OPEN && !note) { el.className = 'ver-card hidden'; return; }
    const can = m.heard && m.talk && !m.req && !isDead(m);
    html = `${note ? `<p class="vc-note">${note}</p>` : ''}` + (VC_OPEN ? (can
      ? `<b>🔏 Freundschaft mit ${nm} besiegeln</b><p>Stelle eine Frage, die nur dein echter Kontakt beantworten kann (z. B. „Wo haben wir uns zuerst gesehen?“). Bestätigst du die Antwort, bekommt ihr beide ein goldenes ✦.</p><input id="vcInput" maxlength="120" placeholder="Deine Frage" autocomplete="off"><div class="vc-btns"><button onclick="verSend()">Frage senden</button><button class="vc-ghost" onclick="toggleVerCard()">Abbrechen</button></div>`
      : `<b>🔏 Freundschaft besiegeln</b><p>Das geht, sobald ihr euch gegenseitig geschrieben habt.</p><div class="vc-btns"><button class="vc-ghost" onclick="toggleVerCard()">Schließen</button></div>`) : `<div class="vc-btns"><button class="vc-ghost" onclick="verNoteClose()">OK</button></div>`);
  }
  el.className = 'ver-card';
  el.innerHTML = html;
  if (m.ver && !vp) fillSafety();
}

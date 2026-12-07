// ── PROFIL (automatisch, nur Name) ─────────────────────────────────────────
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
function fmtId(c) { c = String(c || ''); return c.length === 6 ? c.slice(0, 3) + '-' + c.slice(3) : c; }
function normId(v) { return String(v || '').toLowerCase().replace(/[^a-z]/g, ''); }
function tfetch(url, opts, ms) {
  const ctl = new AbortController();
  const tm = setTimeout(() => ctl.abort(), ms || 10000);
  return fetch(url, Object.assign({}, opts || {}, { signal: ctl.signal })).finally(() => clearTimeout(tm));
}
// Altlast (v1.0.32): "zuletzt online"-Schalter hatte versehentlich den Schlüssel der Gelesen-Markierung überschrieben → alles "ungelesen".
let SEEN_REPAIRED = false;
function repairSeenKey() {
  try {
    const raw = lsGet('sm_chat_seen');
    if (raw === '0' || raw === '1') { lsSet('sm_chat_lastseen', raw); lsSet('sm_chat_seen', '{}'); SEEN_REPAIRED = true; }
  } catch (e) {}
}
repairSeenKey();
function getSeen() { try { return JSON.parse(lsGet('sm_chat_seen') || '{}') || {}; } catch (e) { return {}; } }
function markSeen(room) {
  if (!room) return;
  const m = getSeen(); m[room] = Date.now();
  lsSet('sm_chat_seen', JSON.stringify(m));
}
function getContacts() { try { return JSON.parse(lsGet('sm_chat_contacts') || '{}') || {}; } catch (e) { return {}; } }
function addContact(code, name) {
  if (!code) return;
  const c = getContacts();
  if (c[code] === (name || c[code] || code)) return;
  c[code] = name || c[code] || code;
  lsSet('sm_chat_contacts', JSON.stringify(c));
  try { noteChange(); } catch (e) {} // neuer Kontakt → Sicherungs-Erinnerung
}

// Kontakt-Zustand (nur auf diesem Gerät): req = Anfrage von Unbekannt, heard = er/sie hat geschrieben,
// talk = ich habe nach dem Hören über den Server geantwortet, paused = Gegenüber hat den Kontakt beendet,
// out = meine unbeantworteten Erstnachrichten (Server-Limit 3)
const CLOSED_MARK = '__SM_CLOSED__', FIRST_LIMIT = 3;
function getMeta() { try { return JSON.parse(lsGet('sm_chat_meta') || '{}') || {}; } catch (e) { return {}; } }
function metaOf(code) { return getMeta()[code] || {}; }
// pausiert (Gegenüber hat beendet) ODER Konto des Gegenübers gelöscht → nichts mehr senden, Verlauf bleibt lesbar
function isDead(m) { return !!(m && (m.paused || m.gone)); }
function setMeta(code, patch) { if (!code) return; const m = getMeta(); if (patch && patch.ver && !(m[code] && m[code].ver)) { try { noteChange(); } catch (e) {} } // neu verifiziert → Sicherungs-Erinnerung
  m[code] = Object.assign({}, m[code] || {}, patch); lsSet('sm_chat_meta', JSON.stringify(m)); }
function delMeta(code) { const m = getMeta(); delete m[code]; lsSet('sm_chat_meta', JSON.stringify(m)); }
function getClosedByMe() { try { return JSON.parse(lsGet('sm_chat_closed') || '{}') || {}; } catch (e) { return {}; } }
function setClosedByMe(code, on, name) {
  const c = getClosedByMe();
  if (on) c[code] = { ts: Date.now(), name: name || (c[code] && c[code].name) || '' }; else delete c[code];
  lsSet('sm_chat_closed', JSON.stringify(c));
}
// Beendete Kontakte bleiben (ohne Verlauf) in einer Liste, damit man sie wieder öffnen kann – auch ohne notierte ID
function renderClosedList() {
  const el = document.getElementById('closedList');
  if (!el) return;
  const list = Object.entries(getClosedByMe());
  if (!CODE || !list.length) { el.innerHTML = ''; return; }
  const open = el.querySelector('details') && el.querySelector('details').open;
  el.innerHTML = `<details class="closed-box"${open ? ' open' : ''}><summary>Beendete Kontakte (${list.length})</summary>` + list.map(([code, v]) => {
    const nm = (v && v.name) || fmtId(code);
    return `<div class="closed-item"><div class="avatar">${escapeHtml((nm[0] || '?').toUpperCase())}</div>
      <div class="closed-info"><div class="chat-name">${escapeHtml(nm)}</div><div class="chat-preview">${fmtId(code)}</div></div>
      <button class="note-btn" data-reopen="${escapeHtml(code)}" data-name="${escapeHtml(nm)}">Wieder öffnen</button>
      <button class="chat-del" style="opacity:1" data-forget="${escapeHtml(code)}" aria-label="Aus Liste entfernen" title="Aus Liste entfernen">✕</button></div>`;
  }).join('') + '<p class="closed-hint">Schreibst du dem Kontakt, ist der Chat wieder offen. „✕“ entfernt ihn nur aus dieser Liste.</p></details>';
}
async function reopenContact(code, name) {
  addContact(code, name);
  const room = [CODE, code].sort().join('-');
  await openChat(room, code, name);
}
// Bestehende Kontakte (vor dieser Version) gelten als vertraut
function migrateMeta() {
  const m = getMeta(); let ch = false;
  for (const code of Object.keys(getContacts())) if (!m[code]) { m[code] = { heard: true, talk: true }; ch = true; }
  if (ch) lsSet('sm_chat_meta', JSON.stringify(m));
}
// Nur Kontakte, die ich kenne und angenommen habe, dürfen direkt (P2P) Text/Bilder schicken
function acceptP2PFrom(code) {
  const m = metaOf(code);
  return !!getContacts()[code] && !m.req && !isDead(m) && !getClosedByMe()[code];
}

function showSetup(prefill, msg) {
  document.getElementById('chatListScreen').style.display = 'none';
  document.getElementById('chatDetailScreen').style.display = 'none';
  document.getElementById('loginScreen').classList.remove('hidden');
  const n = document.getElementById('registerName');
  if (prefill) n.value = prefill;
  document.getElementById('registerError').textContent = msg || '';
  try {
    const q = new URLSearchParams(location.search), inv = document.getElementById('lsInvite');
    const hq = typeof handleFromSearch === 'function' ? handleFromSearch(location.search) : '';
    const add = (q.get('add') || '').toLowerCase().replace(/[^a-z]/g, '');
    let who = hq ? '@' + hq : (/^[a-z]{6}$/.test(add) ? add.slice(0, 3) + '-' + add.slice(3) : '');
    const von = (q.get('von') || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 20);
    if (who) { inv.textContent = '💌 Du wurdest eingeladen: Schreib mit ' + who + (hq && von ? ' (empfohlen von @' + von + ')' : '') + '. Lege kurz deinen Namen fest – danach ist der Chat startklar.'; inv.classList.remove('hidden'); }
  } catch (e) {}
}

// ── @Name gleich bei der Anmeldung (optional): Vorschlag aus dem Namen, nie mit Zahlen – sonst Wörter mit "_" (chris_stern) ──
const HD_WORDS = ['stern', 'licht', 'mond', 'wind', 'funke', 'nebel', 'komet', 'nacht', 'himmel', 'feder', 'flamme', 'fluss'];
const HD_NOGO = ['add', 'neu', 'info', 'h', 'ref', 'spotme', 'admin', 'administrator', 'support', 'messenger', 'chat', 'caching', 'help', 'hilfe', 'mod', 'moderator', 'team', 'official', 'offiziell', 'www', 'api', 'landing', 'index', 'root', 'system', 'dragonschain', 'snailstones', 'datenschutz', 'impressum', 'einstern', 'weseeq', 'wesee'];
let hdTok = 0, hdTimer = null, hdProbes = 0, hdTouched = false;
function hdSlug(n) {
  let s = String(n || '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');
  s = s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20).replace(/_+$/, '');
  if (s && s.length < 3) s += '_stern';
  return /^[a-z0-9][a-z0-9_]{2,19}$/.test(s) ? s : '';
}
function hdFit(base, w) { return base.slice(0, 19 - w.length).replace(/_+$/, '') + '_' + w; }
async function hdIsFree(h) { // true frei · false vergeben/reserviert · null unklar (Netz/Limit)
  if (HD_NOGO.includes(h.toLowerCase())) return false;
  try { const r = await tfetch(`${API}/messenger/handle/${encodeURIComponent(h)}`, {}, 8000); return r.status === 404 ? true : (r.status === 429 ? null : false); } catch (e) { return null; }
}
function hdShow(html) { const e = document.getElementById('hdSug'); if (e) e.innerHTML = html; }
async function hdSuggest(fromName) {
  const tok = ++hdTok, nm = document.getElementById('registerName').value, inp = document.getElementById('registerHandle');
  if (fromName && hdTouched) return;
  const base = hdSlug(nm); if (!base) { if (fromName && !hdTouched) inp.value = ''; hdShow(''); return; }
  const cands = [base].concat(HD_WORDS.map(w => hdFit(base, w))), free = [];
  for (const c of cands) {
    if (free.length >= 3 || hdProbes >= 30 || (free.length === 1 && free[0] === base)) break;
    hdProbes++; const f = await hdIsFree(c); if (tok !== hdTok) return;
    if (f === null) { hdShow(''); return; }
    if (f) free.push(c);
  }
  if (!free.length) { hdShow('<span class="no">Dieser Name ist leider schon vergeben – schreib dir einen eigenen @Namen.</span>'); return; }
  if (!hdTouched && !inp.value) inp.value = '@' + free[0];
  const cur = hdClean(inp.value), more = free.filter(f => f !== cur);
  hdShow((free.includes(cur) ? '<span class="ok">✅ @' + cur + (cur === base ? ' ist frei – das wird dein Kurzlink.' : ' ist frei.') + '</span> ' : '')
    + (more.length ? 'Vorschläge: ' + more.map(f => '<button type="button" data-h="' + f + '">@' + f + '</button>').join('') : ''));
}
function hdClean(t) { return String(t || '').normalize('NFKC').replace(/[\s​-‍⁠﻿]/g, '').replace(/^@/, ''); }
async function hdCheckTyped() {
  const tok = ++hdTok, v = hdClean(document.getElementById('registerHandle').value);
  if (!v) { hdShow(''); return; }
  if (!/^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/.test(v)) { hdShow('<span class="no">3–20 Zeichen: Buchstaben, Zahlen und _</span>'); return; }
  const f = await hdIsFree(v); if (tok !== hdTok) return;
  hdShow(f === true ? '<span class="ok">✅ @' + v + ' ist frei.</span>' : f === false ? '<span class="no">@' + v + ' ist leider vergeben.</span>' : '');
}
(function () {
  const n = document.getElementById('registerName'), i = document.getElementById('registerHandle'), s = document.getElementById('hdSug');
  if (!n || !i) return;
  n.addEventListener('input', () => { clearTimeout(hdTimer); hdTimer = setTimeout(() => hdSuggest(true), 700); });
  i.addEventListener('input', () => { hdTouched = !!i.value.trim(); clearTimeout(hdTimer); hdTimer = setTimeout(() => hdTouched ? hdCheckTyped() : hdSuggest(true), 600); });
  s.addEventListener('click', e => { const b = e.target.closest('button[data-h]'); if (!b) return; hdTouched = true; i.value = '@' + b.getAttribute('data-h'); hdCheckTyped(); });
})();
async function hdClaimAfterRegister(code, token) { // nie blockierend: Profil steht, Handle darf auch später im Hub gewählt werden
  const v = hdClean(document.getElementById('registerHandle').value);
  if (!v || !/^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/.test(v)) return '';
  try {
    const r = await tfetch(`${API}/messenger/handle`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, token, handle: v }) }, 15000);
    const j = await r.json().catch(() => ({}));
    if (r.ok) return '✅ @' + (j.handle || v) + ' gehört dir – dein Kurzlink ist bereit';
    if (j.code === 'need_verified') return '@' + v + ' kannst du noch nicht festlegen – wähle ihn später im Hub unter „Ich“.';
    return '@' + v + ' ging leider nicht (' + (j.error || 'vergeben') + ') – wähle im Hub unter „Ich“ einen anderen.';
  } catch (e) { return 'Den @Namen konnte ich gerade nicht festlegen – bitte später im Hub unter „Ich“ nachholen.'; }
}

async function createProfile() {
  const name = document.getElementById('registerName').value.trim();
  const errEl = document.getElementById('registerError');
  const btn = document.getElementById('setupBtn');
  errEl.textContent = '';
  if (!name) { errEl.textContent = 'Bitte einen Namen eingeben'; return; }
  btn.disabled = true;
  try {
    const res = await tfetch(`${API}/messenger/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    }, 20000);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || (res.status === 429 ? 'Zu viele neue Profile von diesem Netzwerk – bitte später erneut versuchen' : 'Anlegen fehlgeschlagen'));
    }
    const { code, token, name: n } = await res.json();
    CODE = code; TOKEN = token; PROFILE = { code, name: n };
    lsSet('sm_chat_code', code);
    lsSet('sm_chat_token', token);
    lsSet('sm_chat_profile', JSON.stringify(PROFILE));
    const hdMsg = await hdClaimAfterRegister(code, token);
    startApp();
    setTimeout(() => { try { hubWizOffer(); } catch (e) {} }, 2500);
    if (hdMsg) setTimeout(() => { try { toastMsg(hdMsg); } catch (e) {} }, 600);
  } catch (e) {
    errEl.textContent = (e && e.name === 'AbortError') ? 'Keine Verbindung – bitte erneut versuchen' : (e.message || 'Anlegen fehlgeschlagen');
  } finally { btn.disabled = false; }
}

function startApp() {
  migrateMeta();
  applyComic();
  // Browser soll die Chats nicht bei Platzmangel löschen
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) {}
  document.getElementById('loginScreen').classList.add('hidden');
  document.getElementById('chatListScreen').style.display = 'block';
  try { initWebRTC(); } catch (e) { console.warn('[P2P]', e); }
  initPolling();
  setTimeout(coreBackfill, 3000);
  initPushNotifications();
  renderChatList();
  pingVisit();
  { const need = lsGet('sm_chat_vsync_v') !== 'v66'; syncVerified(need).then(ok => { if (ok && need) lsSet('sm_chat_vsync_v', 'v66'); }); }
  bgSync();
  eggPublish(false); eggLinkUpdate(); setTimeout(eggRefreshAll, 3000);
  devStart();
  goneCheck();
  publishPub();
  const hq = handleFromSearch(location.search);
  let vonQ = (new URLSearchParams(location.search).get('von') || '').replace(/^@/, '');
  if (!HANDLE_RE.test(vonQ)) vonQ = '';
  if (hq) {
    try { history.replaceState(null, '', location.pathname); } catch (e) {}
    showInvite('h', hq, vonQ);
  }
  const add = new URLSearchParams(location.search).get('add');
  if (add) {
    try { history.replaceState(null, '', location.pathname); } catch (e) {}
    showInvite('id', add, '');
  }
}

// Besuch melden – hält das Profil am Leben (Aufräumen nach 30 Tagen ohne Besuch)
let LAST_VISIT_PING = 0;
function pingVisit() {
  if (!CODE || !TOKEN || Date.now() - LAST_VISIT_PING < 6 * 3600 * 1000) return;
  LAST_VISIT_PING = Date.now();
  tfetch(`${API}/profile/visit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: CODE, token: TOKEN })
  }).catch(() => { LAST_VISIT_PING = 0; });
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) pingVisit(); });

// Start: gespeichertes Profil sofort nutzen (auch offline), Server prüft im Hintergrund
async function autoLogin() {
  const savedCode = lsGet('sm_chat_code');
  const savedToken = lsGet('sm_chat_token');
  if (!savedCode || !savedToken) { showSetup(); return false; }
  CODE = savedCode; TOKEN = savedToken;
  try { PROFILE = JSON.parse(lsGet('sm_chat_profile') || 'null'); } catch (e) { PROFILE = null; }
  if (!PROFILE || !PROFILE.name) PROFILE = { code: CODE, name: CODE };
  startApp();
  verifyProfile();
  return true;
}

async function verifyProfile() {
  try {
    const res = await tfetch(`${API}/auth/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: CODE, token: TOKEN })
    });
    if (res.status === 403) return profileLost();
    if (res.ok) {
      const p = await res.json();
      if (p && p.name) { PROFILE = { code: CODE, name: p.name }; lsSet('sm_chat_profile', JSON.stringify(PROFILE)); }
    }
  } catch (e) { /* offline – egal */ }
}

// Profil gibt es auf dem Server nicht mehr (z. B. 30 Tage ohne Besuch) → neu anlegen lassen
function profileLost() {
  const oldName = PROFILE && PROFILE.name;
  stopRuntime();
  imgDeleteAll();
  wipeLocal();
  showSetup(oldName, 'Dein altes Profil ist abgelaufen (30 Tage ohne Besuch). Lege es kurz neu an – du bekommst eine neue ID und beginnst mit neuen Beziehungen.');
}

function stopRuntime() {
  if (webrtc) { try { webrtc.destroy(); } catch (e) {} webrtc = null; }
  isP2PConnected = false; p2pConnectionTime = null;
  if (POLL_TIMER) clearInterval(POLL_TIMER);
  POLL_TIMER = null;
}

function wipeLocal() {
  try { const pl = bgPlugin(); if (pl) pl.stop(); } catch (e) {}
  try {
    Object.keys(localStorage).filter(k => k.startsWith('sm_chat_')).forEach(k => localStorage.removeItem(k));
  } catch (e) {}
  CODE = null; TOKEN = null; PROFILE = null;
  CURRENT_ROOM = null; PARTNER_CODE = null; PARTNER_NAME = null;
  clearLocalCryptoKey();
}


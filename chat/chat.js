// ── OPEN CHAT & P2P CONNECTION ────────────────────────────────────────────
// ── GEBURTSHELFER: leiser Hinweis „Freundschaft besiegeln?“ (nur lokal, nur Zahlen, nie Server) ──
// Erscheint, wenn der Kontakt zu deinen engen/guten Freunden zählt (Rang aus nahe.js), noch kein ✦ da ist und genug Substanz da ist.
// Höchstens alle 21 Tage je Kontakt; „Nicht jetzt“ bleibt still (der andere erfährt nichts).
function einNaheList() {
  const core = coreGet(), meta = (typeof getMeta === 'function') ? getMeta() : {}, now = Date.now(), dd = x => Math.floor(x / 864e5);
  return Object.keys(core).filter(c => !(meta[c] || {}).gone).map(c => {
    const k = core[c], hi = Math.max(k.m || 0, k.t || 0), lo = Math.min(k.m || 0, k.t || 0), m = meta[c] || {};
    return { code: c, d: k.f ? dd(now - k.f) : 0, f: k.l ? dd(now - k.l) : 60, r: hi ? lo / hi : 0, n: (k.m || 0) + (k.t || 0), a: k.a || 0, v: m.ver ? 1 : 0, req: m.req ? 1 : 0 };
  });
}
function sealHintCand(code) {
  if (typeof EinNahe === 'undefined' || !code) return false;
  const l = EinNahe.rate(einNaheList()), c = l.find(x => x.code === code);
  if (!c || c.v || c.req || c._ring > 1) return false;
  if (c.n < 25 || c.a < 10 || c.r < .4) return false;            // genug Substanz: Gegenseitigkeit, Tiefe, aktive Tage
  let h = {}; try { h = JSON.parse(lsGet('sm_chat_sealhint') || '{}') || {}; } catch (e) {}
  return !h[code] || Date.now() - h[code] > 21 * 864e5;
}
function sealHintCheck() {
  const el = document.getElementById('sealHint'); if (!el) return;
  if (!sealHintCand(PARTNER_CODE) || VC_OPEN || vpOf(PARTNER_CODE)) { el.classList.add('hidden'); return; }
  document.getElementById('sealTxt').textContent = `✦ Ihr schreibt schon lange und viel. Freundschaft mit ${PARTNER_NAME || 'diesem Kontakt'} besiegeln?`;
  el.classList.remove('hidden');
}
function sealHintMark() { let h = {}; try { h = JSON.parse(lsGet('sm_chat_sealhint') || '{}') || {}; } catch (e) {} h[PARTNER_CODE] = Date.now(); lsSet('sm_chat_sealhint', JSON.stringify(h)); }
function sealHintYes() { sealHintMark(); document.getElementById('sealHint').classList.add('hidden'); toggleVerCard(); }
function sealHintNo() { sealHintMark(); document.getElementById('sealHint').classList.add('hidden'); }
async function openChat(room, partnerCode, partnerName) {
  CHAT_OPENED_AT = Date.now();
  CURRENT_ROOM = room;
  PARTNER_CODE = partnerCode;
  PARTNER_NAME = partnerName;
  markSeen(room);

  document.getElementById('chatListScreen').style.display = 'none';
  document.getElementById('chatDetailScreen').style.display = 'flex';
  fitChatToViewport();

  document.getElementById('headerName').textContent = partnerName;
  owlBadge(); eggBadgeHdr();
  cancelReply();
  VC_OPEN = false;
  updateHeaderCode();
  refreshPartnerHandle(partnerCode); loadPartnerSeen(partnerCode);
  setHeaderAv(partnerCode, partnerName);
  updateP2PUI(canSendImage(), canSendImage() ? 'P2P Aktiv' : 'Server-Modus');
  { const hi = document.querySelector('.header-info'); if (hi) hi.classList.remove('ids'); }
  e2eProbe(partnerCode);
  applyChatState();
  updateHeaderVer();
  renderVerCard(); REC_PICK = false; renderRecCard(); if (typeof renderGiftCard === 'function') renderGiftCard();

  await renderMessages();
  try { sealHintCheck(); } catch (e) {}
  blowStart(); shakeStart();

  // Versuch P2P Verbindung herzustellen
  await attemptP2PConnection(partnerCode);
}

async function attemptP2PConnection(partnerCode) {
  // Safety Checks
  if (!webrtc) {
    console.warn('[Chat] WebRTC nicht initialisiert');
    updateP2PUI(false, 'Server-Modus');
    return;
  }

  if (!CODE || !PARTNER_CODE) {
    console.error('[Chat] Missing CODE or PARTNER_CODE:', { CODE, PARTNER_CODE });
    updateP2PUI(false, 'Server-Modus');
    return;
  }

  try {
    console.log('[Chat] Starte P2P-Verbindung zu:', partnerCode);

    // Eigene Anmeldung sicherstellen (kein Warten – Versuche laufen unten wiederholt)
    webrtc.ensureRegistered();

    // 3. Verbindung zum Partner aufbauen – mit Wiederholung (Partner meldet sich evtl. erst später an).
    // Die Seite mit dem kleineren Code startet sofort, die andere erst nach ~8 s als Nachzügler,
    // damit nicht beide gleichzeitig verbinden.
    startP2PAttempts(partnerCode);

    // Nach 3 s ohne P2P ruhig "Server-Modus" anzeigen
    setTimeout(() => {
      if (!canSendImage()) updateP2PUI(false, 'Server-Modus');
    }, 3000);

  } catch (err) {
    console.error('[Chat] P2P Verbindung fehlgeschlagen:', err);
    updateP2PUI(false, 'Server-Modus');

    // Bei peer-unavailable: Partner vielleicht noch nicht eingeloggt
    // Das ist OK — wir fallen in den Server-Modus (Polling)
    if (err.type === 'peer-unavailable') {
      console.log('[Chat] Partner noch nicht online — Server-Modus aktiv');
    }
  }
        }

let P2P_ATTEMPT_TIMER = null;
function startP2PAttempts(partnerCode) {
  if (P2P_ATTEMPT_TIMER) clearInterval(P2P_ATTEMPT_TIMER);
  let n = 0;
  const step = () => {
    // Chat zu oder anderer Chat offen → aufhören
    if (!webrtc || PARTNER_CODE !== partnerCode) { clearInterval(P2P_ATTEMPT_TIMER); P2P_ATTEMPT_TIMER = null; return; }
    if (webrtc.isConnectedTo(partnerCode)) { clearInterval(P2P_ATTEMPT_TIMER); P2P_ATTEMPT_TIMER = null; return; }
    webrtc.ensureRegistered();
    if (webrtc.isPeerReady() && (CODE < partnerCode || n >= 2)) {
      try { webrtc.initiateConnection(partnerCode); } catch (e) { console.warn('[Chat] connect:', e); }
    }
    if (++n >= 12) { clearInterval(P2P_ATTEMPT_TIMER); P2P_ATTEMPT_TIMER = null; }
  };
  P2P_ATTEMPT_TIMER = setInterval(step, 4000);
  step();
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && webrtc) { webrtc.ensureRegistered(); if (PARTNER_CODE && !webrtc.isConnectedTo(PARTNER_CODE)) startP2PAttempts(PARTNER_CODE); }
});

async function sendReadinessInvite(partnerCode) {
  try {
    const res = await fetch(`${API}/invites/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: CODE,
        to: partnerCode,
        // Zeitfenster für dieses Treffen
        time_start: Date.now(),
        time_end: Date.now() + 2 * 60 * 60 * 1000  // 2 Stunden
      })
    });
    
    if (!res.ok) throw new Error('Invite fehlgeschlagen');
    console.log('[Chat] Bereit-Invite gesendet');
  } catch (err) {
    console.error('[Chat] Invite Error:', err);
    // Nicht fatal - P2P funktioniert trotzdem manchmal ohne Invite
  }
}

function goBackToList() {
  try { voxCancel(); } catch (e) {}
  blowStop(); shakeStop();
  if (P2P_ATTEMPT_TIMER) { clearInterval(P2P_ATTEMPT_TIMER); P2P_ATTEMPT_TIMER = null; }
  markSeen(CURRENT_ROOM);
  CURRENT_ROOM = null;
  PARTNER_CODE = null;
  PARTNER_NAME = null;
  
  // P2P Connection nicht schließen, sondern im Hintergrund halten
  // Optional: webrtc.cleanup(); wenn du Connection pro Chat schliessen willst
  
  document.getElementById('chatDetailScreen').style.display = 'none';
  document.getElementById('chatListScreen').style.display = 'block';
  renderChatList();
}

// ── MESSAGES ──────────────────────────────────────────────────────────────
async function getMessages() {
  if (!CURRENT_ROOM) return [];
  return await loadRoomMessages(CURRENT_ROOM);
}

async function saveMessages(msgs) {
  if (!CURRENT_ROOM) return;
  await saveRoomMessages(CURRENT_ROOM, msgs);
}

let FX_PENDING = [];
// ── Tagestrenner + Lesesterne ⭐/✨ ─────────────────────────────────────────
function dayKey(ts) { const d = new Date(ts); return d.getFullYear() * 400 + d.getMonth() * 32 + d.getDate(); }
function dayLabel(ts) {
  const k = dayKey(ts), n = Date.now();
  if (k === dayKey(n)) return 'Heute';
  if (k === dayKey(n - 86400000)) return 'Gestern';
  const d = new Date(ts); return `${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() : ''}`;
}
function daySep(m, prev) { return (!prev || dayKey(prev.ts) !== dayKey(m.ts)) ? `<div class="day-sep"><span>${dayLabel(m.ts)}</span></div>` : ''; }
function rdOn() { return lsGet('sm_chat_rd') === '1'; }
function setRd(on) {
  lsSet('sm_chat_rd', on ? '1' : '0');
  tfetch(`${API}/messenger/rd`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: CODE, token: TOKEN, on: !!on }) }, 15000)
    .then(r => { if (!r.ok) throw 0; setMsg(on ? '✅ Lesesterne an (gegenseitig)' : 'Lesesterne aus'); if (on) reportRead(CURRENT_ROOM); })
    .catch(() => setMsg('Keine Verbindung – bitte später erneut umschalten'));
}
function setTimeShow(on) { lsSet('sm_chat_tshow', on ? '1' : '0'); if (CURRENT_ROOM) renderMessages(); }
function rdSentGet() { try { return JSON.parse(lsGet('sm_chat_rdsent') || '{}') || {}; } catch (e) { return {}; } }
let RD_BUSY = false, RD_PULL = 0;
// Leser: "diese Nachrichten habe ich gelesen" (nur Zeitmarken, nur wenn der Chat offen und sichtbar ist)
async function reportRead(room) {
  if (!rdOn() || !room || room !== CURRENT_ROOM || !PARTNER_CODE || document.hidden || RD_BUSY) return;
  if (room !== [CODE, PARTNER_CODE].sort().join('-')) return;
  const sent = rdSentGet(), last = sent[room] || 0;
  const msgs = await loadRoomMessages(room);
  const ts = msgs.filter(m => m.from !== CODE && m.ts > last && m.kind !== 'egghint').map(m => m.ts);
  if (!ts.length) return;
  RD_BUSY = true;
  try {
    const r = await tfetch(`${API}/messenger/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: CODE, token: TOKEN, partner: PARTNER_CODE, ts: ts.slice(-100) }) }, 10000);
    if (r.ok) { sent[room] = Math.max(...ts); lsSet('sm_chat_rdsent', JSON.stringify(sent)); } // auch wenn der Partner aus hat: nie nachträglich melden
  } catch (e) {} finally { RD_BUSY = false; }
}
// Absender: welche meiner Nachrichten wurden gelesen? (offener Chat, höchstens alle 8 s)
async function pullReads() {
  if (!rdOn() || !CURRENT_ROOM || !PARTNER_CODE || document.hidden) return;
  const now = Date.now(); if (now - RD_PULL < 8000) return; RD_PULL = now;
  const room = CURRENT_ROOM;
  try {
    const open = (await loadRoomMessages(room)).filter(m => m.from === CODE && m.status !== 'read' && m.kind !== 'egghint');
    if (!open.length) return;
    const since = Math.min(...open.map(m => m.ts));
    const r = await tfetch(`${API}/messenger/reads/${PARTNER_CODE}?code=${CODE}&token=${encodeURIComponent(TOKEN)}&since=${since}`, {}, 10000);
    if (!r.ok) return;
    const j = await r.json(); if (!j.on || !j.ts.length) return;
    const set = new Set(j.ts), cur = await loadRoomMessages(room); let ch = false;
    cur.forEach(m => { if (m.from === CODE && m.status !== 'read' && set.has(m.ts)) { m.status = 'read'; ch = true; } });
    if (ch) { await saveRoomMessages(room, cur); if (room === CURRENT_ROOM) renderMessages(); }
  } catch (e) {}
}
async function renderMessages(appendOnly = false) {
  const container = document.getElementById('messages');
  const msgs = await getMessages();

  const renderMsg = (m) => {
    const isMine = m.from === CODE;
    const isMed = m.kind === 'image' || m.kind === 'voice' || m.kind === 'egghint';
    const qq = isMed ? null : parseQuote(m.text);
    const txt0 = qq ? qq.body : m.text;
    const sn = !isMed && SNAIL_RE.test(txt0), txt = sn ? txt0.replace(SNAIL_RE, '') : txt0;
    const wfx0 = !isMed ? wordFxOf(txt) : null; if (wfx0 && wordFxPlay(m)) FX_PENDING.push(wfx0);
    const snEl0 = sn ? snailPlay(m) : null, snPlay = snEl0 != null, snSty = snPlay ? `--sd:-${snEl0.toFixed(2)}s` : '', snCls = sn ? ' snail-msg' + (snPlay ? ' snail-play' : '') : '', snEl = snPlay ? '<span class="snail-crawl" aria-hidden="true">🐌</span>' : '';
    const qHtml = qq ? quoteHtml(m, qq, msgs) : '';
    // Nur "gesendet" (✓) vs. "zugestellt" (✓✓) – bewusst KEIN Lesestatus
    // und KEINE zusätzliche Uhrzeit dafür (würde Online-Zeiten verraten).
    // Sterne statt Uhr: ✨ gesendet, ⭐ gelesen (nur wenn beide „Lesesterne“ an haben). Uhrzeit nur auf Wunsch (Hub) oder per Lang-Drücken.
    const statusTick = isMine
      ? (m.status === 'read'
          ? '<span class="msg-star read" title="Gelesen">⭐</span>'
          : '<span class="msg-star" title="Gesendet">✨</span>')
      : '';
    const showT = lsGet('sm_chat_tshow') === '1';
    const time = (showT ? new Date(m.ts).toLocaleTimeString('de-DE', {hour:'2-digit', minute:'2-digit'}) : '') + (sn ? (showT ? ' 🐌' : '🐌') : '');
    const tmEl = (time || statusTick) ? `<div class="msg-time">${time}${statusTick}</div>` : '';
    const body = m.kind === 'egghint'
      ? eggHintHtml(m, isMine)
      : m.kind === 'voice'
      ? voxHtml(m)
      : m.kind === 'image'
      ? `<img class="chat-img ${isMine ? '' : 'blur'}" data-err="${escapeHtml(m.err || '')}" data-iid="${escapeHtml(m.iid)}" alt="Bild">${isMine ? '' : '<div class="img-tap">Tippen zum Anzeigen</div>'}`
      : qHtml + escapeHtml(txt);
    if (!isMed && comicOn()) {
      const pm = parseMood(txt);
      const BADGES = { question: '?', shout: '!', love: '♥', whisper: '…', scare: '!?', anger: '#@!', laugh: 'HA', sad: '💧', tired: 'Zzz', idea: '💡', cool: '😎' };
      const badge = BADGES[pm.mood] || '';
      const tilt = ((m.ts % 5) - 2) * 0.35;
      return `<div class="message ${isMine ? 'mine' : 'other'} cm cm-${pm.mood}${snCls}" data-ts="${m.ts}" style="--tilt:${tilt}deg;${snSty}">${badge ? `<span class="cm-badge${/^[?!♥…]$/.test(badge) || /\p{Extended_Pictographic}/u.test(badge) ? '' : ' w'}">${badge}</span>` : ''}${qHtml}<span class="cm-txt">${escapeHtml(pm.text)}</span>${tmEl}${snEl}</div>`;
    }
    return `<div class="message ${isMine ? 'mine' : 'other'}${m.kind === 'image' ? ' has-img' : m.kind === 'voice' ? ' has-vox' : m.kind === 'egghint' ? ' has-egg' : ''}${snCls}" data-ts="${m.ts}"${snSty ? ` style="${snSty}"` : ''}>${body}${tmEl}${snEl}</div>`;
  };

  // FIX: Bei jeder eingehenden Nachricht wurde vorher die komplette Liste
  // neu gebaut (innerHTML = alles) → Reflow/Ruckeln bei langen Chats.
  // Jetzt: nur neue Nachrichten anhängen, wenn wir schon im selben Room sind.
  if (appendOnly && container.dataset.room === CURRENT_ROOM && msgs.length > RENDERED_MSG_COUNT) {
    const neue = msgs.slice(RENDERED_MSG_COUNT);
    const base = RENDERED_MSG_COUNT;
    container.insertAdjacentHTML('beforeend', neue.map((m, i) => daySep(m, msgs[base + i - 1]) + renderMsg(m)).join(''));
  } else {
    container.innerHTML = msgs.map((m, i) => daySep(m, msgs[i - 1]) + renderMsg(m)).join('');
    container.dataset.room = CURRENT_ROOM;
  }

  RENDERED_MSG_COUNT = msgs.length;
  try { reportRead(CURRENT_ROOM); pullReads(); } catch (e) {}
  try { owlCheck(msgs); } catch (e) {}
  if (FX_PENDING.length) { const w = FX_PENDING[FX_PENDING.length - 1]; FX_PENDING = []; setTimeout(() => wordFx(w), 250); }
  container.scrollTop = container.scrollHeight;
  hydrateImages(container).then(() => { container.scrollTop = container.scrollHeight; });
  hydrateVoice(container);
}


// ── COMIC-STIL: Sprechblasen je Stimmung ───────────────────────────────────
// Die Stimmung reist als Emoji am Nachrichtenanfang ("💥 Echt jetzt!") – kein Server-Umbau,
// alte Versionen zeigen einfach das Emoji. Frage wird automatisch bei "?" am Ende erkannt.
const COMIC_KEY = 'sm_chat_comic';        // '1' an, '0' aus, leer = noch nicht entschieden
const MOODS = { '🗯': 'thought', '💥': 'wow', '📣': 'shout', '🤫': 'whisper', '💗': 'love',
  '😱': 'scare', '😡': 'anger', '😂': 'laugh', '😢': 'sad', '😴': 'tired', '💡': 'idea', '😎': 'cool', '📜': 'narrator' };
const MOOD_ICON = { speech: '💬', question: '❓', thought: '🗯️', wow: '💥', shout: '📣', whisper: '🤫', love: '💗',
  scare: '😱', anger: '😡', laugh: '😂', sad: '😢', tired: '😴', idea: '💡', cool: '😎', narrator: '📜' };
const MOOD_RE = new RegExp('^(' + Object.keys(MOODS).map(k => k === '🗯' ? '🗯\\uFE0F?' : k).join('|') + ')\\s+([\\s\\S]*)$', 'u');
let CUR_MOOD = '';
function comicOn() { return lsGet(COMIC_KEY) === '1'; }
// 🐌 Schneckenpost: Präfix "🐌 " (alte Versionen zeigen es einfach als Emoji). Beim Empfänger kriecht die Blase herein.
const SNAIL_RE = /^🐌\s+/u;
function parseMood(text) {
  let t = String(text || ''), snail = false;
  if (SNAIL_RE.test(t)) { t = t.replace(SNAIL_RE, ''); snail = true; }
  const m = t.match(MOOD_RE);
  if (m) return { mood: MOODS[m[1].replace('️', '')], text: m[2], snail };
  if (/\?[!?\s]*$/.test(t.trim())) return { mood: 'question', text: t, snail };
  return { mood: 'speech', text: t, snail };
}
let SNAIL_NEXT = false;
const SNAIL_SEEN = (() => { try { return new Set(JSON.parse(lsGet('sm_chat_snailseen') || '[]')); } catch (e) { return new Set(); } })();
// Kriecht diese Nachricht jetzt herein? Nur einmal, nur frisch (< 10 min), nur im offenen Chat.
// Gibt null (nicht abspielen) oder die schon verstrichene Zeit in s zurück. Wird die Liste mitten in der Animation neu gebaut
// (z. B. wenn das ✓✓ eintrifft), läuft sie per negativem animation-delay nahtlos weiter.
const SNAIL_DUR = 3.4, SNAIL_START = {};
function snailPlay(m) {
  if (SNAIL_START[m.ts] != null) { const el = (performance.now() - SNAIL_START[m.ts]) / 1000; return el < SNAIL_DUR ? el : null; }
  if (SNAIL_SEEN.has(m.ts)) return null;
  SNAIL_SEEN.add(m.ts); try { lsSet('sm_chat_snailseen', JSON.stringify([...SNAIL_SEEN].slice(-100))); } catch (e) {}
  if (!(!!CURRENT_ROOM && !document.hidden && Date.now() - m.ts < 600000 && !matchMedia('(prefers-reduced-motion: reduce)').matches)) return null;
  SNAIL_START[m.ts] = performance.now(); return 0;
}
function applyComic() {
  const c = document.getElementById('messages');
  if (c) c.classList.toggle('comic', comicOn());
}
function setComic(on) {
  lsSet(COMIC_KEY, on ? '1' : '0');
  applyComic(); updateComicHint();
  if (CURRENT_ROOM) renderMessages();
}
function updateComicHint() {
  const el = document.getElementById('comicHint');
  if (!el) return;
  const bb = document.getElementById('backupBar');
  if (lsGet(COMIC_KEY) !== null || (bb && !bb.classList.contains('hidden'))) { el.className = 'backup-bar hidden'; el.innerHTML = ''; return; }
  el.className = 'backup-bar comic-hint';
  el.innerHTML = `<span>🗯️ <b>Neu:</b> Comic-Stil – Sprechblasen mit Gefühl! Du kannst es jederzeit im Profil ändern.</span>
    <span class="bk-btns"><button class="note-btn" onclick="setComic(true)">Ausprobieren</button><button class="note-btn ghost" onclick="setComic(false)">Nein danke</button></span>`;
}
function toggleMoodMore() {
  const t = document.getElementById('moodTray'); t.classList.toggle('more');
  const b = document.getElementById('moodMore'); const on = t.classList.contains('more');
  b.innerHTML = (on ? '◂' : '▸') + '<span>' + (on ? 'weniger' : 'mehr') + '</span>';
}
function composerSync() { const i = document.getElementById('msgInput'), b = document.querySelector('.input-bar'); if (i && b) b.classList.toggle('typing', i.value.trim().length > 0); }
setInterval(composerSync, 600);
// 📎 Mehr-Menü (Platz für weitere Chat-Funktionen)
function toggleAttMenu(ev) {
  if (ev) ev.stopPropagation();
  const m = document.getElementById('attMenu'); if (!m) return;
  if (!m.classList.contains('hidden')) { m.classList.add('hidden'); return; }
  const it = [['✦', 'Besiegelung', 'toggleVerCard()']];
  try { if (document.getElementById('eggBtn') && !document.getElementById('eggBtn').classList.contains('hidden')) it.push(['🥚', 'Easter Egg Hinweis senden', 'openEggHelp()']); } catch (e) {}
  try { if (metaOf(PARTNER_CODE).ver) it.push(['🎁', 'Song schenken', 'gfOpenSend()']); } catch (e) {}
  it.push(['🌟', 'Sternkarte', 'starMap()']);
  it.push(['🥚', 'Eiersuche', "location.href='eier.html'"]);
  m.innerHTML = it.map(x => `<button type="button" onclick="document.getElementById('attMenu').classList.add('hidden');${x[2]}"><span>${x[0]}</span>${x[1]}</button>`).join('');
  m.classList.remove('hidden');
}
document.addEventListener('click', (e) => { const m = document.getElementById('attMenu'); if (m && !m.classList.contains('hidden') && !m.contains(e.target)) m.classList.add('hidden'); });
function toggleMoodTray() { document.getElementById('moodTray').classList.toggle('hidden'); }
function pickMood(m) {
  CUR_MOOD = m;
  document.getElementById('moodBtn').textContent = m || '💬';
  document.getElementById('moodBtn').classList.toggle('on', !!m);
  document.querySelectorAll('#moodTray button').forEach(b => b.classList.toggle('sel', b.dataset.mood === m));
  document.getElementById('moodTray').classList.add('hidden');
  document.getElementById('msgInput').focus();
}


// ── TÖNE: alles live per WebAudio erzeugt (keine Audiodateien) ─────────────
// Beim Senden (leiser Bestätigungston) und beim Empfangen (voll). Nur bei sichtbarer Seite.
const SND_KEY = 'sm_chat_snd', SNDV_KEY = 'sm_chat_snd_vol';
let AC = null;
function sndOn() { return lsGet(SND_KEY) === '1'; }
function sndVol() { const v = lsGet(SNDV_KEY); return v === '1' || v === '3' ? v : '2'; }
function setSnd(on) { lsSet(SND_KEY, on ? '1' : '0'); if (on) { sndCtx(); testSnd(); } }
function setSndVol(v) { lsSet(SNDV_KEY, v); testSnd(); }
function testSnd() { playMood('wow', 'in', true); }
function sndCtx() {
  try {
    if (!AC) { const C = window.AudioContext || window.webkitAudioContext; if (!C) return null; AC = new C(); }
    if (AC.state === 'suspended') AC.resume().catch(() => {});
    return AC;
  } catch (e) { return null; }
}
// Browser erlaubt Ton erst nach einer Berührung → beim ersten Tippen freischalten
document.addEventListener('pointerdown', () => { if (sndOn()) sndCtx(); }, { passive: true });
function sndTone(c, out, t, o) {
  const osc = c.createOscillator(), g = c.createGain(), d = o.d || 0.15;
  osc.type = o.type || 'sine';
  osc.frequency.setValueAtTime(o.f, t);
  if (o.f2) osc.frequency.exponentialRampToValueAtTime(o.f2, t + d);
  if (o.vib) { const l = c.createOscillator(), lg = c.createGain(); l.frequency.value = o.vib; lg.gain.value = o.f * 0.06; l.connect(lg); lg.connect(osc.frequency); l.start(t); l.stop(t + d + 0.05); }
  let node = osc;
  if (o.lp) { const f = c.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = o.lp; osc.connect(f); node = f; }
  node.connect(g); g.connect(out);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(o.g || 0.2, t + (o.at || 0.008));
  g.gain.exponentialRampToValueAtTime(0.0001, t + d);
  osc.start(t); osc.stop(t + d + 0.05);
}
function sndNoise(c, out, t, o) {
  const len = Math.max(1, Math.floor(c.sampleRate * o.d)), buf = c.createBuffer(1, len, c.sampleRate), data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  const src = c.createBufferSource(); src.buffer = buf;
  const f = c.createBiquadFilter(); f.type = o.type || 'bandpass'; f.frequency.value = o.f || 2000;
  const g = c.createGain();
  src.connect(f); f.connect(g); g.connect(out);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(o.g || 0.1, t + (o.at || 0.01));
  g.gain.exponentialRampToValueAtTime(0.0001, t + o.d);
  src.start(t); src.stop(t + o.d + 0.02);
}
const SOUNDS = {
  speech:  (c, o, t) => sndTone(c, o, t, { f: 560, f2: 300, d: 0.09, g: 0.28 }),
  question:(c, o, t) => { sndTone(c, o, t, { f: 520, d: 0.13, type: 'triangle', g: 0.25 }); sndTone(c, o, t + 0.13, { f: 700, d: 0.2, type: 'triangle', g: 0.25 }); },
  thought: (c, o, t) => sndTone(c, o, t, { f: 420, d: 0.5, g: 0.2, vib: 7, at: 0.12 }),
  wow:     (c, o, t) => { sndNoise(c, o, t, { d: 0.2, f: 1400, type: 'lowpass', g: 0.35 }); sndTone(c, o, t, { f: 120, f2: 45, d: 0.4, g: 0.5 }); sndTone(c, o, t, { f: 900, f2: 220, d: 0.16, type: 'square', g: 0.12, lp: 2500 }); },
  shout:   (c, o, t) => { sndTone(c, o, t, { f: 300, d: 0.16, type: 'sawtooth', g: 0.2, lp: 1600 }); sndTone(c, o, t + 0.19, { f: 340, d: 0.24, type: 'sawtooth', g: 0.2, lp: 1600 }); },
  whisper: (c, o, t) => sndNoise(c, o, t, { d: 0.4, f: 3200, g: 0.07, at: 0.15 }),
  love:    (c, o, t) => [784, 988, 1175].forEach((f, i) => sndTone(c, o, t + i * 0.1, { f, d: 0.3, g: 0.2 })),
  scare:   (c, o, t) => sndTone(c, o, t, { f: 400, f2: 1500, d: 0.32, type: 'sawtooth', g: 0.14, lp: 2600, vib: 14 }),
  anger:   (c, o, t) => { sndTone(c, o, t, { f: 95, f2: 70, d: 0.42, type: 'sawtooth', g: 0.3, lp: 420, vib: 22 }); sndTone(c, o, t, { f: 101, f2: 74, d: 0.42, type: 'square', g: 0.12, lp: 380 }); },
  laugh:   (c, o, t) => [600, 520, 600, 520].forEach((f, i) => sndTone(c, o, t + i * 0.11, { f, d: 0.08, type: 'triangle', g: 0.25 })),
  sad:     (c, o, t) => { sndTone(c, o, t, { f: 440, f2: 330, d: 0.28, g: 0.2, vib: 6 }); sndTone(c, o, t + 0.28, { f: 330, f2: 230, d: 0.4, g: 0.2, vib: 6 }); },
  tired:   (c, o, t) => sndTone(c, o, t, { f: 320, f2: 170, d: 0.7, g: 0.16, at: 0.2 }),
  idea:    (c, o, t) => { sndTone(c, o, t, { f: 1319, d: 0.5, g: 0.22 }); sndTone(c, o, t + 0.09, { f: 1760, d: 0.45, g: 0.14 }); },
  cool:    (c, o, t) => { sndTone(c, o, t, { f: 200, f2: 340, d: 0.28, type: 'sawtooth', g: 0.2, lp: 700 }); sndNoise(c, o, t, { d: 0.03, f: 5000, type: 'highpass', g: 0.15 }); },
  verify:  (c, o, t) => [523, 659, 784, 1047].forEach((f, i) => sndTone(c, o, t + i * 0.09, { f, d: 0.35, g: 0.2 })),
  narrator:(c, o, t) => [0, 0.06, 0.12].forEach(d => sndNoise(c, o, t + d, { d: 0.025, f: 4500, type: 'highpass', g: 0.22 }))
};
function playMood(mood, dir, force) {
  if (!force && (!sndOn() || document.hidden)) return;
  const c = sndCtx();
  if (!c) return;
  const fn = SOUNDS[mood] || SOUNDS.speech;
  const master = c.createGain();
  master.gain.value = ({ '1': 0.45, '2': 1, '3': 1.8 }[sndVol()]) * (dir === 'out' ? 0.5 : 1);
  master.connect(c.destination);
  try { fn(c, master, c.currentTime + 0.02); } catch (e) {}
}
function playIncoming(text) { playMood(parseMood(stripQuoteText(text)).mood, 'in'); }


// ── VERIFIZIERUNG (goldenes ✦) – immer zwischen genau 2 Chatpartnern ─────
// Ablauf: A stellt eine Frage → B antwortet → A bestätigt ("Stimmt") → beide bekommen ✦.
// Die Schritte laufen als unsichtbare Steuer-Nachrichten (🔏…) über das normale Postfach.
const VCTRL = '🔏';
const VCTRL_RE = /^🔏(Q|A|OK|NO|X|UN|R|G)\|([a-z0-9]{4,12})(?:\|([\s\S]*))?$/u;
let VC_OPEN = false;
function vpOf(code) { return metaOf(code).vp || null; }
function verRid() { return Math.random().toString(36).slice(2, 8).padEnd(6, 'x'); }
async function sendCtrl(partner, text) {
  try {
    const wire = await e2eWrap(partner, text);
    const res = await tfetch(`${API}/message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: partner, sender_code: CODE, sender_name: PROFILE?.name || CODE, message: wire, spot_type: 'messenger_chat', token: TOKEN })
    }, 15000);
    return res.ok;
  } catch (e) { return false; }
}
function verifyServer(partner, on) {
  tfetch(`${API}/messenger/verify`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: CODE, token: TOKEN, partner, on })
  }, 15000).catch(() => {});
}
// Alle lokal EinStern-Freunde beim Server nachmelden (idempotent) – heilt verlorene Einzelmeldungen
async function syncVerified(force) {
  try {
    const last = Number(lsGet('sm_chat_vsync') || 0);
    if (!force && Date.now() - last < 6 * 3600 * 1000) return;
    const m = getMeta(), partners = Object.keys(m).filter(k => m[k] && m[k].ver);
    if (!partners.length) return;
    const r = await tfetch(`${API}/messenger/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: CODE, token: TOKEN, partners })
    }, 15000);
    if (r.ok) { lsSet('sm_chat_vsync', String(Date.now())); return true; }
  } catch (e) {}
  return false;
}
function verifiedFx(code) {
  playMood('verify', 'in');
  try {
    const nm = getContacts()[code] || PARTNER_NAME || '';
    document.getElementById('seeName').textContent = nm ? nm + ' ✦' : '';
    const el = document.getElementById('seeFx'); el.classList.remove('hidden'); el.classList.remove('go'); void el.offsetWidth; el.classList.add('go');
    clearTimeout(window._seeT); window._seeT = setTimeout(hideSee, 2600);
  } catch (e) {}
}
function hideSee() { const el = document.getElementById('seeFx'); if (el) el.classList.add('hidden'); }
function handleControl(from, text) {
  const m = String(text).match(VCTRL_RE);
  if (!m) return false;
  const t = m[1], id = m[2], body = (m[3] || '').slice(0, 160);
  const mt = metaOf(from);
  if (!getContacts()[from] || mt.req) return true; // nur von bekannten Kontakten
  const vp = mt.vp || null;
  if (t === 'R') {
    // Empfehlung: nur von EinStern-Freunde, nie sich selbst / schon bekannte Kontakte
    const rm = body.match(/^([a-z]{6})\|([\s\S]*)$/);
    if (rm && mt.ver && rm[1] !== CODE && rm[1] !== from && !getContacts()[rm[1]] && !getClosedByMe()[rm[1]]) {
      const list = (mt.rc || []).filter(x => x.code !== rm[1]);
      list.push({ id, code: rm[1], name: rm[2].replace(/[\r\n]/g, ' ').trim().slice(0, 30) || fmtId(rm[1]), ts: Date.now() });
      setMeta(from, { rc: list.slice(-5) });
      playMood('question', 'in');
    }
  } else if (t === 'G') {
    if (typeof gfReceive === 'function') gfReceive(from, id, m[3] || '');
  } else if (t === 'Q') {
    if (!mt.ver) { setMeta(from, { vp: { id, role: 'answerer', q: body, st: 'ask-in' }, vnote: '' }); playMood('question', 'in'); }
  } else if (t === 'A') {
    if (vp && vp.role === 'asker' && vp.id === id && vp.st === 'asked') { setMeta(from, { vp: Object.assign({}, vp, { st: 'judge', a: body }) }); playMood('question', 'in'); }
  } else if (t === 'OK') {
    if (vp && vp.role === 'answerer' && vp.id === id && vp.st === 'answered') { setMeta(from, { ver: true, vp: null, vnote: '' }); verifyServer(from, true); verifiedFx(from); }
  } else if (t === 'NO') {
    if (vp && vp.id === id) setMeta(from, { vp: null, vnote: 'no' });
  } else if (t === 'X') {
    if (vp && vp.id === id) setMeta(from, { vp: null, vnote: 'x' });
  } else if (t === 'UN') {
    if (mt.ver) { setMeta(from, { ver: false, vp: null, vnote: 'un' }); verifyServer(from, false); }
  }
  refreshVerUI(from);
  return true;
}
function refreshVerUI(from) {
  if (CURRENT_ROOM && from === PARTNER_CODE) { updateHeaderVer(); renderVerCard(); renderRecCard(); if (typeof renderGiftCard === 'function') renderGiftCard(); }
  renderChatList();
}
function updateHeaderCode() {
  const el = document.getElementById('headerCode');
  if (!el || !PARTNER_CODE) return;
  const hh = metaOf(PARTNER_CODE).h;
  el.textContent = (hh ? '@' + hh + ' · ' : '') + fmtId(PARTNER_CODE);
}
// ── Grobes "zuletzt online" (gegenseitig, nur 3 Stufen) ───────────────────
const SEEN_TXT = { today: 'zuletzt online: heute', week: 'zuletzt online: diese Woche', older: 'zuletzt online: länger her' };
let SEEN_CACHE = {};
function setSeen(on) {
  lsSet('sm_chat_lastseen', on ? '1' : '0'); SEEN_CACHE = {};
  tfetch(`${API}/messenger/seen`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: CODE, token: TOKEN, on: !!on }) }, 15000)
    .then(r => { if (!r.ok) throw 0; setMsg(on ? '✅ „Zuletzt online“ an (gegenseitig)' : '„Zuletzt online“ aus'); })
    .catch(() => setMsg('Keine Verbindung – bitte später erneut umschalten'));
}


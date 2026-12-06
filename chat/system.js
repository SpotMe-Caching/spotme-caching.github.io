// ── POLLING ───────────────────────────────────────────────────────────────
let POLLING = false;
async function initPolling() {
  if (POLL_TIMER) clearInterval(POLL_TIMER);
  POLL_TIMER = setInterval(pollOnce, 5000); // alle 5 Sekunden
  pollOnce();                                // und sofort beim Start
}
// sofort neu abholen, sobald die App wieder sichtbar ist oder Netz zurückkehrt
document.addEventListener('visibilitychange', () => { if (!document.hidden) { pollOnce(); eggPublish(false); RD_PULL = 0; try { reportRead(CURRENT_ROOM); } catch (e) {} } });
window.addEventListener('online', () => pollOnce());
window.addEventListener('focus', () => pollOnce());

async function pollOnce() {
    if (!CODE || POLLING || DEV_REPLACED) return;
    POLLING = true;
    try { reportRead(CURRENT_ROOM); pullReads(); } catch (e) {}

    try {
      // ── 1. Nachrichten abholen (wie bisher) ──
      const actQ = (CURRENT_ROOM && PARTNER_CODE && !document.hidden) ? `&active=${encodeURIComponent(PARTNER_CODE)}` : '';
      const res = await tfetch(`${API}/messages/${CODE}?spot_type=messenger_chat&token=${encodeURIComponent(TOKEN)}${actQ}`);
      if (res.ok) {
        const newMsgs = await res.json();
        if (newMsgs.length) {
          let renderedAny = false;
          let listNeedsUpdate = false;
          let sndText = null;
          const retryIds = new Set();

          for (let m of newMsgs) {
            const room = [CODE, m.sender_code].sort().join('-');

            // Hinweis: Gegenüber hat den Kontakt beendet → Chat pausieren (nichts speichern)
            if (m.message === CLOSED_MARK) {
              if (getContacts()[m.sender_code] && !getClosedByMe()[m.sender_code]) {
                setMeta(m.sender_code, { paused: true });
                listNeedsUpdate = true;
                if (room === CURRENT_ROOM) applyChatState();
              }
              continue;
            }
            // Von mir beendete Kontakte: nichts annehmen
            if (getClosedByMe()[m.sender_code]) continue;
            // 🔒 Ende-zu-Ende-Text: entschlüsseln, danach läuft alles wie bisher (Steuernachrichten, Eier, Zitate …)
            if (String(m.message).startsWith(E2_MARK)) {
              const pl = await e2eOpen(m.sender_code, m.message);
              if (pl == null) {
                const n = (E2_FAIL.get(m.id) || 0) + 1; E2_FAIL.set(m.id, n);
                if (n < 6) { retryIds.add(m.id); continue; }   // später nochmal (Schlüssel evtl. noch nicht da)
                m = { ...m, message: '🔒 Nachricht nicht lesbar – Schlüssel abgleichen (Kontakt öffnen → 🔏 → 🔑)' };
              } else m = { ...m, message: pl };
            } else if (E2E_ENFORCE && metaOf(m.sender_code).e2e === 1 && !String(m.message).startsWith('🖼') && !String(m.message).startsWith('🎤')) {
              m = { ...m, message: '⚠ (unverschlüsselt) ' + m.message };
            }
            // Bild über den Server (nur von EinStern-Freunden)
            if (String(m.message).startsWith(IMG_MARK) || String(m.message).startsWith(VOX_MARK)) {
              if (!metaOf(m.sender_code).ver) { continue; }
              setMeta(m.sender_code, { heard: true, paused: false, out: 0 });
              const rr = await receiveServerImage(m, room);
              if (rr === 'retry') { retryIds.add(m.id); continue; }
              listNeedsUpdate = true; sndText = String(m.message).startsWith(VOX_MARK) ? '🎤 Sprachnachricht' : '📷 Bild';
              if (room === CURRENT_ROOM) { markSeen(room); await renderMessages(true); renderedAny = true; applyChatState(); }
              continue;
            }
            // 🥚 Eier-Lotse-Hinweis (nur von Kontakten, max. 3/Tag; Text kommt nie vom Absender, nur Ei-ID + Stufe)
            if (String(m.message).startsWith('🥚|')) {
              if (await receiveEggHint(m, room)) {
                listNeedsUpdate = true; sndText = '🥚 Easter Egg Hinweis';
                if (room === CURRENT_ROOM) { markSeen(room); await renderMessages(true); renderedAny = true; applyChatState(); }
              }
              continue;
            }
            // Besiegelungs-Schritte: nie als Chat-Nachricht anzeigen
            if (String(m.message).startsWith(VCTRL)) { if (handleControl(m.sender_code, m.message)) listNeedsUpdate = true; continue; }
            const knownBefore = !!getContacts()[m.sender_code];
            if (!knownBefore) setMeta(m.sender_code, { req: true, heard: true });
            else setMeta(m.sender_code, { heard: true, paused: false, out: 0 });

            const msgs = await loadRoomMessages(room);

            const exists = msgs.some(e => e.sid === m.id) || msgs.some(e =>
              !e.sid && e.from === m.sender_code && e.text === m.message
            );
            if (m.sender_name) addContact(m.sender_code, m.sender_name);

            if (!exists) {
              msgs.push({
                from: m.sender_code,
                fromName: m.sender_name,
                text: m.message,
                sid: m.id,
                ts: new Date(m.created_at).getTime()
              });
              await saveRoomMessages(room, msgs);
              listNeedsUpdate = true;
              sndText = m.message;

              if (room === CURRENT_ROOM) {
                markSeen(room);
                await renderMessages(true);
                renderedAny = true;
                applyChatState();
              }
            }
          }

          if (sndText !== null) playIncoming(sndText);

          // Empfang bestätigen – erst dann löscht der Server die Nachrichten
          fetch(`${API}/messages/${CODE}/ack`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: TOKEN, ids: newMsgs.filter(x => !retryIds.has(x.id)).map(x => x.id) })
          }).catch(() => {});
          if (renderedAny && !canSendImage()) {
            updateP2PUI(false, 'Server-Modus');
          }
          if (listNeedsUpdate && !renderedAny) {
            renderChatList();
          }
        }
      }

      // Peer bei Bedarf wieder anmelden (selbst gebremst: höchstens alle 15 s, nie parallel)
      if (webrtc) webrtc.ensureRegistered();

    } catch (e) {
      console.error('Polling-Fehler:', e);
    } finally {
      POLLING = false;
    }
}


// ── MOBILE KEYBOARD DETECTION ─────────────────────────────────────────────
// Tastatur: Chat-Fenster passt sich der sichtbaren Fläche an → Eingabefeld bleibt über der Tastatur
function fitChatToViewport() {
  const el = document.getElementById('chatDetailScreen');
  if (!el || el.style.display !== 'flex') return;
  const vv = window.visualViewport;
  // Oben und unten am Layout-Fenster verankern; unten so viel Platz lassen, wie die Tastatur verdeckt
  let bottom = 0;
  if (vv) bottom = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
  el.style.top = '0px';
  el.style.height = 'auto';
  el.style.bottom = bottom + 'px';
  const m = document.getElementById('messages');
  if (m) m.scrollTop = m.scrollHeight;
}
function detectKeyboard() { fitChatToViewport(); }
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitChatToViewport);
  window.visualViewport.addEventListener('scroll', fitChatToViewport);
}
window.addEventListener('resize', fitChatToViewport);
let KB_TIMER = null;
document.addEventListener('focusin', (e) => {
  if (e.target && e.target.id === 'msgInput') {
    fitChatToViewport();
    if (KB_TIMER) clearInterval(KB_TIMER);
    KB_TIMER = setInterval(fitChatToViewport, 250); // Fallback, falls der Browser keine Ereignisse schickt
    window.scrollTo(0, 0);
  }
});
document.addEventListener('focusout', (e) => {
  if (e.target && e.target.id === 'msgInput') {
    setTimeout(() => { if (document.activeElement && document.activeElement.id === 'msgInput') return; if (KB_TIMER) clearInterval(KB_TIMER); KB_TIMER = null; fitChatToViewport(); }, 400);
  }
});

// ── HELPERS ───────────────────────────────────────────────────────────────
function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = String(s);
  return d.innerHTML;
}

// ── UI HELPERS ─────────────────────────────────────────────────────────────
function updateP2PUI(active, message) {
  const indicator = document.getElementById('p2pIndicator');
  const statusText = document.getElementById('p2pStatusText');
  const banner = document.getElementById('p2pBanner');
  const bannerText = document.getElementById('p2pBannerText');
  const bannerIcon = banner ? banner.querySelector('.icon') : null;

  if (!indicator) return;

  if (active) {
    indicator.className = 'p2p-indicator p2p-active e2e-ok';
    statusText.textContent = '🔑🔒 Direkt verschlüsselt (P2P)';
    banner.className = 'p2p-banner p2p';
    if (bannerIcon) bannerIcon.textContent = '🔒';
    bannerText.textContent = (message && message !== 'P2P Aktiv')
      ? message
      : 'Direct P2P Connection - Deine Nachrichten sind privat!';
    isP2PConnected = true;
  } else {
    const st = (typeof e2eState === 'function') ? e2eState(PARTNER_CODE) : 'unknown';
    indicator.className = 'p2p-indicator p2p-inactive' + (st === 'on' ? ' e2e-ok' : '');
    statusText.textContent = st === 'on' ? '🔑🔒 Ende-zu-Ende gesichert' : st === 'off' ? '🔓 Kontakt noch ohne Verschlüsselung' : '🔑 Schlüssel wird geprüft …';
    banner.className = 'p2p-banner server';
    if (bannerIcon) bannerIcon.textContent = st === 'on' ? '🔒' : '☁️';
    bannerText.innerHTML = st === 'on' ? 'Ende-zu-Ende verschlüsselt – der Server sieht nur Chiffrat' : 'Server-Relay - Nachrichten werden temporär gespeichert';
    isP2PConnected = false;
  }
}
  
// ── SERVICE WORKER REGISTRATION ───────────────────────────────────────────
if ('serviceWorker' in navigator) {
  const hadCtl = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('/chat/sw.js', { updateViaCache: 'none' })
    .then(reg => {
      console.log('[SW] Registered:', reg);
      // Update-Prüfung auch bei langem Offenhalten / Zurückkehren in die App (Edge, Opera, Brave prüfen sonst selten)
      let last = Date.now();
      const chk = () => { if (Date.now() - last > 5 * 60 * 1000) { last = Date.now(); reg.update().catch(() => {}); } };
      document.addEventListener('visibilitychange', () => { if (!document.hidden) chk(); });
      window.addEventListener('focus', chk);
      setInterval(chk, 5 * 60 * 1000);
    })
    .catch(console.error);
  // Neue Version aktiv geworden → Seite war noch die alte: Hinweis (oder gleich neu laden, wenn die App im Hintergrund ist)
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadCtl || reloaded) return;
    if (document.hidden) { reloaded = true; location.reload(); return; }
    const bar = document.getElementById('updBar'); if (bar) bar.classList.remove('hidden');
  });
}
function applyUpdate() { location.reload(); }
// ── ANTWORT / ZITAT ─────────────────────────────────────────────────────────
// Wire-Format (nur Text, kein Server-Umbau): erste Zeile "↩ <Auszug> ⟨m|o⟩", danach die Antwort.
// m = zitierte Nachricht stammt vom Absender, o = vom Empfänger. Alte Versionen zeigen es einfach als Text.
// Angezeigt wird, wenn möglich, der lokal gespeicherte Original-Text (nicht der übermittelte Auszug).
const QUOTE_RE = /^↩ ([^\n]{0,100}?) ⟨([mo])⟩\n([\s\S]*)$/;
let REPLY_TO = null; // { byMe, excerpt, who }
function parseQuote(text) { const q = String(text || '').match(QUOTE_RE); return q ? { excerpt: q[1], senderIsAuthor: q[2] === 'm', body: q[3] } : null; }
function stripQuoteText(text) { const q = parseQuote(text); return q ? q.body : String(text || ''); }
function quoteExcerpt(m) {
  if (!m) return '';
  if (m.kind === 'image') return '📷 Bild';
  if (m.kind === 'voice') return '🎤 Sprachnachricht';
  if (m.kind === 'egghint') return '🥚 Easter Egg Hinweis';
  return parseMood(stripQuoteText(m.text)).text.replace(/\s+/g, ' ').trim().slice(0, 80);
}
function findQuoted(msgs, m, q) {
  const idx = msgs.indexOf(m);
  const author = q.senderIsAuthor ? m.from : (m.from === CODE ? PARTNER_CODE : CODE);
  for (let i = idx - 1; i >= 0; i--) { const o = msgs[i]; if (o.from === author && quoteExcerpt(o) === q.excerpt) return o; }
  return null;
}
function quoteHtml(m, q, msgs) {
  const orig = findQuoted(msgs, m, q);
  const authorIsMe = (q.senderIsAuthor ? m.from : (m.from === CODE ? PARTNER_CODE : CODE)) === CODE;
  const who = authorIsMe ? 'Du' : (PARTNER_NAME || fmtId(PARTNER_CODE));
  return `<div class="qt" ${orig ? `data-qts="${orig.ts}"` : ''}><b>${escapeHtml(who)}</b><span>${escapeHtml(orig ? quoteExcerpt(orig) : q.excerpt)}</span></div>`;
}
async function startReplyTo(el) {
  const input = document.getElementById('msgInput');
  if (!el || !input || input.disabled || !PARTNER_CODE) return;
  const byMe = el.classList.contains('mine');
  const m = (await getMessages()).find(x => String(x.ts) === el.dataset.ts && (x.from === CODE) === byMe);
  if (!m) return;
  REPLY_TO = { byMe, excerpt: quoteExcerpt(m) };
  document.getElementById('replyWho').textContent = byMe ? 'Du' : (PARTNER_NAME || fmtId(PARTNER_CODE));
  document.getElementById('replyTxt').textContent = REPLY_TO.excerpt;
  document.getElementById('replyBar').classList.remove('hidden');
  try { navigator.vibrate && navigator.vibrate(12); } catch (e) {}
  input.focus();
}
function cancelReply() { REPLY_TO = null; const b = document.getElementById('replyBar'); if (b) b.classList.add('hidden'); }
let MENU_EL = null;
function showMsgMenu(el, x, y) {
  MENU_EL = el;
  const mn = document.getElementById('msgMenu'); if (!mn) return;
  { const ts = +el.dataset.ts; let tl = mn.querySelector('.mm-time'); if (!tl) { tl = document.createElement('div'); tl.className = 'mm-time'; mn.insertBefore(tl, mn.firstChild); }
    tl.textContent = ts ? `${dayLabel(ts)}, ${new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}` : ''; }
  mn.classList.remove('hidden');
  const w = mn.offsetWidth || 170, h = mn.offsetHeight || 90;
  mn.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2)) + 'px';
  mn.style.top = Math.max(8, Math.min(window.innerHeight - h - 8, y - h - 14)) + 'px';
  try { navigator.vibrate && navigator.vibrate(15); } catch (e) {}
}
function hideMsgMenu() { const mn = document.getElementById('msgMenu'); if (mn) mn.classList.add('hidden'); }
function menuReply() { const el = MENU_EL; hideMsgMenu(); startReplyTo(el); }
async function menuCopy() {
  const el = MENU_EL; hideMsgMenu(); if (!el) return;
  const t = (el.querySelector('.cm-txt') || el.cloneNode(true)).textContent;
  let body = t;
  if (!el.querySelector('.cm-txt')) { const c = el.cloneNode(true); c.querySelectorAll('.qt,.msg-time,.img-tap').forEach(n => n.remove()); body = c.textContent; }
  try { await navigator.clipboard.writeText(String(body).trim()); } catch (e) {}
}
function jumpToQuoted(ts) {
  const t = document.querySelector(`#messages .message[data-ts="${ts}"]`);
  if (!t) return;
  t.scrollIntoView({ block: 'center', behavior: 'smooth' });
  t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash');
  setTimeout(() => t.classList.remove('flash'), 1400);
}
// Langes Drücken auf ➤ = Schneckenpost (Easter Egg). Der Klick danach wird geschluckt.
function initSnailSend() {
  const bar = document.querySelector('.input-bar'), btn = bar && bar.querySelector('button[onclick="sendMessage()"]'); if (!btn) return;
  let timer = null, fired = false;
  const cancel = () => { clearTimeout(timer); timer = null; };
  btn.addEventListener('pointerdown', () => { fired = false; cancel(); timer = setTimeout(() => {
    fired = true; timer = null;
    if (!document.getElementById('msgInput').value.trim()) return;
    SNAIL_NEXT = true; eggFound('snail'); try { navigator.vibrate && navigator.vibrate(30); } catch (e) {}
    toastMsg('🐌 Schneckenpost unterwegs …'); sendMessage();
  }, 550); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => btn.addEventListener(ev, cancel));
  bar.addEventListener('click', (e) => { if (fired && e.target.closest('button[onclick="sendMessage()"]')) { e.stopImmediatePropagation(); e.preventDefault(); fired = false; } }, true);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}
if (document.querySelector('.input-bar')) initSnailSend(); else document.addEventListener('DOMContentLoaded', initSnailSend);
(function initReplyGestures() {
  const c = document.getElementById('messages'); if (!c) return;
  let st = null, lp = null;
  const reset = () => { clearTimeout(lp); if (st && st.el) { st.el.style.translate = ''; st.el.classList.remove('swiping'); } st = null; };
  c.addEventListener('touchstart', (e) => {
    const el = e.target.closest && e.target.closest('.message');
    if (!el || e.touches.length !== 1) { reset(); return; }
    const t = e.touches[0]; st = { el, x: t.clientX, y: t.clientY, dx: 0, drag: false };
    clearTimeout(lp);
    lp = setTimeout(() => { if (st && !st.drag) { const s0 = st; st = null; showMsgMenu(s0.el, s0.x, s0.y); } }, 550);
  }, { passive: true });
  c.addEventListener('touchmove', (e) => {
    if (!st) return;
    const t = e.touches[0], dx = t.clientX - st.x, dy = t.clientY - st.y;
    if (!st.drag && (Math.abs(dy) > 12 || dx < -12) && Math.abs(dy) > Math.abs(dx) * 0.7) { reset(); return; }
    if (!st.drag && dx > 10 && dx > Math.abs(dy) * 1.5) { st.drag = true; clearTimeout(lp); st.el.classList.add('swiping'); }
    if (st.drag) { st.dx = dx; st.el.style.translate = Math.max(0, Math.min(dx, 72)) + 'px'; }
  }, { passive: true });
  c.addEventListener('touchend', () => {
    if (st && st.drag && st.dx > 55) startReplyTo(st.el);
    reset();
  }, { passive: true });
  c.addEventListener('touchcancel', reset, { passive: true });
  c.addEventListener('click', (e) => {
    const q = e.target.closest && e.target.closest('.qt');
    if (q && q.dataset.qts) jumpToQuoted(q.dataset.qts);
  });
  c.addEventListener('dblclick', (e) => { const el = e.target.closest && e.target.closest('.message'); if (el && !('ontouchstart' in window)) startReplyTo(el); });
  c.addEventListener('contextmenu', (e) => {
    const el = e.target.closest && e.target.closest('.message'); if (!el) return;
    if ('ontouchstart' in window) { e.preventDefault(); return; }
    e.preventDefault(); showMsgMenu(el, e.clientX, e.clientY);
  });
  document.addEventListener('pointerdown', (e) => { if (!(e.target.closest && e.target.closest('#msgMenu'))) hideMsgMenu(); }, true);
})();

// ── Kontakt hat sein Konto gelöscht: Hinweis am Profil-Icon, Chat bleibt (nur lesen / selbst löschen) ──
async function goneCheck() {
  if (!CODE || !TOKEN) return;
  const codes = Object.keys(getContacts());
  if (!codes.length) return;
  let gone;
  try {
    const res = await tfetch(`${API}/messenger/gone`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: CODE, token: TOKEN, codes }) });
    if (!res.ok) return;
    gone = (await res.json()).gone || [];
  } catch (e) { return; }
  let changed = false;
  for (const c of codes) {
    const isGone = gone.includes(c), was = !!metaOf(c).gone;
    if (isGone !== was) { setMeta(c, { gone: isGone }); changed = true; }
  }
  if (!changed) return;
  try { renderChatList(); } catch (e) {}
  if (PARTNER_CODE) applyChatState();
}
async function deleteGoneChat() {
  if (!CURRENT_ROOM) return;
  if (await deleteChat(CURRENT_ROOM, PARTNER_NAME, false)) goBackToList();
}
setInterval(() => { if (!document.hidden) goneCheck(); }, 300000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) goneCheck(); });

// ── Geräte-Abgleich: dieselbe ID auf mehreren Geräten/Apps (PWA, Browser, APK) ──
let DEV_REPLACED = false;
function devId() {
  let d = null; try { d = localStorage.getItem('sm_dev'); } catch (e) {}
  if (!d || !/^[a-z0-9]{12,40}$/.test(d)) {
    const a = new Uint8Array(12); (window.crypto || window.msCrypto).getRandomValues(a);
    d = Array.from(a, x => (x % 36).toString(36)).join('');
    try { localStorage.setItem('sm_dev', d); } catch (e) {}
  }
  return d;
}
async function devCheck(claim) {
  if (!CODE || !TOKEN) return null;
  let r = null;
  try {
    const res = await tfetch(`${API}/messenger/device`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: CODE, token: TOKEN, dev: devId(), claim: claim === true }) });
    if (!res.ok) return null;
    r = await res.json();
  } catch (e) { return null; }
  const bar = document.getElementById('devBar'), gone = document.getElementById('devGone');
  if (r.replaced) {
    DEV_REPLACED = true;
    stopRuntime();
    try { const pl = bgPlugin(); if (pl) pl.stop(); } catch (e) {}
    if (bar) bar.classList.add('hidden');
    if (gone) gone.classList.remove('hidden');
  } else {
    if (DEV_REPLACED) { DEV_REPLACED = false; location.reload(); return r; } // wieder übernommen → sauber neu starten
    if (gone) gone.classList.add('hidden');
    let dis = false; try { dis = sessionStorage.getItem('sm_dev_dis') === '1'; } catch (e) {}
    if (bar) bar.classList.toggle('hidden', !(r.others > 0) || dis);
  }
  return r;
}
async function devClaim() {
  const r = await devCheck(true);
  if (!r) { const m = document.getElementById('setMsg'); if (m) m.textContent = 'Keine Verbindung – bitte später erneut.'; return; }
  try { sessionStorage.removeItem('sm_dev_dis'); } catch (e) {}
  const bar = document.getElementById('devBar'); if (bar) bar.classList.add('hidden');
}
function devDismiss() { try { sessionStorage.setItem('sm_dev_dis', '1'); } catch (e) {} const b = document.getElementById('devBar'); if (b) b.classList.add('hidden'); }
function devStart() {
  // frisch aus einer Sicherung eingespielt → dieses Gerät übernimmt, alte werden ersetzt
  let claim = false; try { claim = localStorage.getItem('sm_dev_claim') === '1'; localStorage.removeItem('sm_dev_claim'); } catch (e) {}
  devCheck(claim);
}
setInterval(() => { if (!document.hidden) devCheck(false); }, 300000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) devCheck(false); });

// ── Hintergrund-Benachrichtigung (nur in der Android-App, ohne Google/FCM) ──
function bgPlugin() {
  try { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpotMeBackground) || null; } catch (e) { return null; }
}
async function bgRefresh() {
  const pl = bgPlugin(); const box = document.getElementById('bgBox');
  if (!pl || !box || !/SpotMeApp\//.test(navigator.userAgent)) return;
  box.classList.remove('hidden');
  let st = null; try { st = await pl.getStatus(); } catch (e) {}
  const on = lsGet('sm_chat_bg') === '1';
  document.getElementById('bgToggle').checked = on;
  const info = document.getElementById('bgInfo');
  if (info) info.innerHTML = !on ? 'Aus – Benachrichtigungen kommen nur, solange die App geöffnet ist.' :
    `Verbindung: <b>${st && st.running ? 'aktiv ✓' : 'startet …'}</b><br>Akku-Optimierung: <b>${st && st.batteryExempt ? 'aus ✓' : 'an – Nachrichten können sich verspäten'}</b>`;
}
async function setBg(on) {
  const pl = bgPlugin(); if (!pl || !CODE || !TOKEN) return;
  try {
    if (on) { await pl.start({ code: CODE, token: TOKEN, api: API }); lsSet('sm_chat_bg', '1'); }
    else { await pl.stop(); lsSet('sm_chat_bg', '0'); }
  } catch (e) { lsSet('sm_chat_bg', '0'); const m = document.getElementById('setMsg'); if (m) m.textContent = 'Konnte nicht umgeschaltet werden.'; }
  setTimeout(bgRefresh, 800);
}
function bgBattery() { const pl = bgPlugin(); if (pl) pl.openBatterySettings().catch(() => {}); setTimeout(bgRefresh, 4000); }
function bgAppSettings() { const pl = bgPlugin(); if (pl) pl.openAppSettings().catch(() => {}); }
// Beim Start Zugangsdaten auffrischen / Dienst am Leben halten; bei gelöschtem Profil beenden
function bgSync() {
  const pl = bgPlugin(); if (!pl) return;
  if (CODE && TOKEN && lsGet('sm_chat_bg') === '1') pl.start({ code: CODE, token: TOKEN, api: API }).catch(() => {});
  bgRefresh();
}

// Speicher gegen automatisches Aufräumen schützen (Chat-Daten + Sicherung) und Installationsstatus anzeigen
async function initPersist() {
  let pers = null;
  try { if (navigator.storage && navigator.storage.persist) { pers = await navigator.storage.persisted(); if (!pers) pers = await navigator.storage.persist(); } } catch (e) {}
  const app = (window.matchMedia && ['standalone', 'fullscreen', 'minimal-ui'].some(m => matchMedia(`(display-mode: ${m})`).matches)) || navigator.standalone === true;
  const el = document.getElementById('instInfo');
  if (el) el.innerHTML = `Installiert als App: <b>${app ? 'ja ✓' : 'nein – nur Browser-Tab oder Verknüpfung'}</b><br>Speicher geschützt: <b>${pers === null ? 'unbekannt' : pers ? 'ja ✓' : 'nein (Browser kann bei Platzmangel aufräumen)'}</b>`;
}
initPersist();
// ── Android-App (APK): in der App Version/Update-Hinweis, im Browser (Android) optional anbieten ──
async function initApk() {
  const um = navigator.userAgent.match(/SpotMeApp\/(\d+)\.(\d+)\.(\d+)/);
  const isAndroid = /Android/i.test(navigator.userAgent);
  const standalone = (window.matchMedia && matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches) || navigator.standalone === true;
  if (!um && !isAndroid) return; // auch installierte Web-Apps (PWA) sollen zur App wechseln können
  let info = null;
  try { const r = await fetch('/chat/app-version.json?t=' + Date.now(), { cache: 'no-store' }); if (r.ok) info = await r.json(); } catch (e) {}
  if (!info || !/^\d+\.\d+\.\d+$/.test(info.version || '')) return; // noch kein APK veröffentlicht → nichts anbieten
  const cmp = (a, b) => { for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] - b[i]; } return 0; };
  if (um) {
    const cur = [+um[1], +um[2], +um[3]], lat = info.version.split('.').map(Number);
    const el = document.getElementById('instInfo');
    if (el) el.innerHTML += `<br>SpotMe-App (APK): <b>Version ${cur.join('.')}</b>`;
    if (cmp(lat, cur) > 0) {
      const bar = document.getElementById('updBar');
      if (bar && info.page && /^https:\/\/github\.com\//.test(info.page)) {
        bar.textContent = '📲 Neue App-Version ' + info.version + ' – tippen zum Download';
        bar.onclick = () => { window.open(info.page, '_blank'); };
        bar.classList.remove('hidden');
      }
    }
    return;
  }
  const box = document.getElementById('apkBox');
  if (box && /^https:\/\/github\.com\//.test(info.apk || '')) {
    document.getElementById('apkLink').href = info.apk; document.getElementById('apkPage').href = info.page || info.apk;
    box.classList.remove('hidden');
  }
}
initApk();


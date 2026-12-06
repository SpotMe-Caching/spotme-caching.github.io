// ── EMPFEHLEN ──────────────────────────────────────────────────────────────
// A (besiegelt mit C) empfiehlt B an C. B muss "darf empfohlen werden" aktiviert haben (Server-Flag).
// C bekommt eine Karte und kann B eine ganz normale Anfrage schicken – B entscheidet dann selbst.
const REC_KEY = 'sm_chat_rec';
let REC_PICK = false, REC_CACHE = {};
function recOn() { return lsGet(REC_KEY) === '1'; }
function setRec(on) {
  lsSet(REC_KEY, on ? '1' : '0');
  tfetch(`${API}/messenger/rec`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: CODE, token: TOKEN, on: !!on })
  }, 15000).then(r => { if (!r.ok) throw 0; setMsg(on ? '✅ Empfehlungen erlaubt' : 'Empfehlungen aus'); }).catch(() => setMsg('Keine Verbindung – bitte später erneut umschalten'));
}
async function recFlag(code) {
  const c = REC_CACHE[code];
  if (c && Date.now() - c.ts < 60000) return c;
  try {
    const r = await tfetch(`${API}/profile/${code}?spot=messenger`, {}, 10000);
    if (!r.ok) return { ok: false, rec: false, ts: Date.now() };
    const j = await r.json();
    return (REC_CACHE[code] = { ok: true, rec: !!j.rec, pub: !!j.pub, pubtext: j.pubtext || '', name: j.name || '', handle: j.handle || '', ts: Date.now() });
  } catch (e) { return { ok: false, rec: false, ts: Date.now() }; }
}
async function recPick() {
  REC_PICK = true; VC_OPEN = false; renderVerCard();
  const el = document.getElementById('recCard'); el.className = 'ver-card rec-card';
  el.innerHTML = '<b>🤝 Wen empfiehlst du?</b><p class="vc-wait">Prüfe, wer Empfehlungen erlaubt …</p>';
  const m = getMeta(), cs = getContacts();
  const cands = Object.keys(m).filter(k => m[k] && m[k].ver && cs[k] && k !== PARTNER_CODE);
  if (!cands.length) { el.innerHTML = '<b>🤝 Empfehlen</b><p>Du hast keinen weiteren EinStern-Freund (goldenes ✦), den du empfehlen könntest.</p><div class="vc-btns"><button class="vc-ghost" onclick="recClose()">Schließen</button></div>'; return; }
  const fl = await Promise.all(cands.map(k => recFlag(k)));
  if (!REC_PICK) return;
  el.innerHTML = '<b>🤝 Wen empfiehlst du ' + escapeHtml(PARTNER_NAME || '') + '?</b><p>Nur Kontakte, die Empfehlungen erlaubt haben, können gewählt werden.</p>' +
    cands.map((k, i) => `<div class="rec-row"><span>${escapeHtml(cs[k])} <small>${fmtId(k)}</small></span>${fl[i].rec ? `<button onclick="recSend('${k}')">Empfehlen</button>` : '<em>erlaubt es nicht</em>'}</div>`).join('') +
    '<div class="vc-btns"><button class="vc-ghost" onclick="recClose()">Schließen</button></div>';
}
// Empfehlung per Link: /s/<Handle des Empfohlenen>?von=<mein Handle> – Vorschau zeigt "empfohlen von @ich" (Server prüft Besiegelung + Erlaubnis)
async function recLink() {
  const m = metaOf(PARTNER_CODE); if (!m.ver || !m.h) return;
  toastMsg('⏳ Bereite den Link vor …');
  delete REC_CACHE[PARTNER_CODE];
  const f = await recFlag(PARTNER_CODE);
  if (!f.ok) { toastMsg('Keine Verbindung – bitte später erneut versuchen'); return; }
  if (!f.pub) { toastMsg(escapeHtml(PARTNER_NAME || 'Dieser Kontakt') + ' hat „Öffentlich per Link empfehlbar" nicht erlaubt.'); return; }
  await ensureHD();
  const von = HD && HD.handle ? '?von=' + encodeURIComponent(HD.handle) : '';
  const url = `${API.replace(/\/api\/?$/, '')}/s/${m.h}${von}`;
  const text = f.pubtext || ''; // mit Text: fertiger Post; ohne: eigener Text wird beim Teilen dazugeschrieben
  const r = await shareOut({ title: 'Spot-Chat', text, url });
  if (r === 'shared' && !text) toastMsg('Schreib im Post deinen eigenen Empfehlungstext dazu ✍️');
  else if (r === 'copied' && !text) toastMsg('✅ Link kopiert – schreib deinen eigenen Text dazu');
}
function recClose() { REC_PICK = false; renderRecCard(); }
async function recSend(code) {
  const cs = getContacts(), mt = metaOf(code);
  if (!PARTNER_CODE || !cs[code] || !mt.ver) return;
  const f = await recFlag(code);
  if (!f.rec) { renderRecCard('Dieser Kontakt erlaubt keine Empfehlungen (mehr).'); return; }
  const ok = await sendCtrl(PARTNER_CODE, `${VCTRL}R|${verRid()}|${code}|${String(cs[code]).slice(0, 30)}`);
  REC_PICK = false;
  renderRecCard(ok ? '✅ Empfehlung an ' + escapeHtml(PARTNER_NAME || '') + ' gesendet.' : 'Nicht gesendet – bitte später erneut versuchen.');
}
function renderRecCard(note) {
  const el = document.getElementById('recCard');
  if (!el) return;
  if (REC_PICK) return;
  const rc = PARTNER_CODE ? (metaOf(PARTNER_CODE).rc || []) : [];
  const r = rc[0], nm = escapeHtml(PARTNER_NAME || '');
  let html = note ? `<p class="vc-note">${note}</p>` : '';
  if (r) html += `<b>🤝 ${nm} empfiehlt dir ${escapeHtml(r.name)}</b><p>${nm} hat dich mit <b>${escapeHtml(r.name)}</b> (${fmtId(r.code)}) bekannt gemacht – ${escapeHtml(r.name)} hat Empfehlungen erlaubt. Du schickst nur eine normale Anfrage, ${escapeHtml(r.name)} entscheidet selbst.</p><div class="vc-btns"><button onclick="recAccept('${r.code}')">💬 Anfrage schicken</button><button class="vc-ghost" onclick="recDismiss('${r.code}')">Nein danke</button></div>`;
  if (!html) { el.className = 'ver-card rec-card hidden'; el.innerHTML = ''; return; }
  el.className = 'ver-card rec-card'; el.innerHTML = html;
}
function recDismiss(code) {
  const rc = (metaOf(PARTNER_CODE).rc || []).filter(x => x.code !== code);
  setMeta(PARTNER_CODE, { rc }); renderRecCard(); renderChatList();
}
async function recAccept(code) {
  const f = await recFlag(code);
  if (!f.ok) return renderRecCard('Server gerade nicht erreichbar – bitte später erneut versuchen.');
  if (!f.rec) { recDismiss(code); return renderRecCard('Diese Person erlaubt keine Empfehlungen (mehr) – es wurde nichts gesendet.'); }
  const from = PARTNER_CODE;
  setMeta(from, { rc: (metaOf(from).rc || []).filter(x => x.code !== code) });
  addContact(code, f.name || fmtId(code));
  if (f.handle) setMeta(code, { h: f.handle });
  await openChat([CODE, code].sort().join('-'), code, f.name || fmtId(code));
}
function verNoteClose() { setMeta(PARTNER_CODE, { vnote: '' }); renderVerCard(); }
async function verSend() {
  const i = document.getElementById('vcInput'), q = (i && i.value || '').trim();
  if (q.length < 3) { if (i) i.focus(); return; }
  const id = verRid();
  setMeta(PARTNER_CODE, { vp: { id, role: 'asker', q, st: 'asked' }, vnote: '' });
  VC_OPEN = true; renderVerCard();
  const ok = await sendCtrl(PARTNER_CODE, `${VCTRL}Q|${id}|${q}`);
  if (!ok) { setMeta(PARTNER_CODE, { vp: null, vnote: '' }); VC_OPEN = true; renderVerCard(); const el = document.getElementById('verCard'); el.insertAdjacentHTML('afterbegin', '<p class="vc-note">Nicht gesendet – bitte später erneut versuchen.</p>'); }
}
async function verAnswer() {
  const i = document.getElementById('vcInput'), a = (i && i.value || '').trim(), vp = vpOf(PARTNER_CODE);
  if (!vp || !a) { if (i) i.focus(); return; }
  const ok = await sendCtrl(PARTNER_CODE, `${VCTRL}A|${vp.id}|${a}`);
  if (!ok) { const el = document.getElementById('verCard'); el.insertAdjacentHTML('afterbegin', '<p class="vc-note">Nicht gesendet – bitte später erneut versuchen.</p>'); return; }
  setMeta(PARTNER_CODE, { vp: Object.assign({}, vp, { st: 'answered', a }) });
  renderVerCard();
}
async function verJudge(yes) {
  const vp = vpOf(PARTNER_CODE);
  if (!vp) return;
  const ok = await sendCtrl(PARTNER_CODE, `${VCTRL}${yes ? 'OK' : 'NO'}|${vp.id}`);
  if (!ok) { const el = document.getElementById('verCard'); el.insertAdjacentHTML('afterbegin', '<p class="vc-note">Nicht gesendet – bitte später erneut versuchen.</p>'); return; }
  if (yes) { setMeta(PARTNER_CODE, { ver: true, vp: null, vnote: '' }); verifyServer(PARTNER_CODE, true); verifiedFx(PARTNER_CODE); VC_OPEN = true; }
  else { setMeta(PARTNER_CODE, { vp: null, vnote: '' }); VC_OPEN = false; }
  updateHeaderVer(); renderVerCard(); renderChatList();
}
async function verCancel() {
  const vp = vpOf(PARTNER_CODE);
  if (!vp) return;
  sendCtrl(PARTNER_CODE, `${VCTRL}X|${vp.id}`);
  setMeta(PARTNER_CODE, { vp: null, vnote: '' });
  VC_OPEN = false; renderVerCard(); renderChatList();
}
async function verUnverify() {
  if (!confirm('Besiegelung mit ' + (PARTNER_NAME || 'diesem Kontakt') + ' aufheben? Das ✦ verschwindet bei euch beiden.')) return;
  sendCtrl(PARTNER_CODE, `${VCTRL}UN|${verRid()}`);
  setMeta(PARTNER_CODE, { ver: false, vp: null, vnote: '' });
  verifyServer(PARTNER_CODE, false);
  VC_OPEN = false; updateHeaderVer(); renderVerCard(); renderChatList();
}

// ── SEND MESSAGE (P2P Priority + Fallback) ────────────────────────────────
// ── EINGABE: mehrzeilig, Auto-Grow, Strg/Cmd+Enter zum Senden ─────────────
// Return/Enter macht jetzt einen Zeilenumbruch (Standard-Textarea-Verhalten).
// Zum Senden: Button ➤ oder Strg+Enter / Cmd+Enter für Desktop-Tester.
(function setupMsgInput() {
  const input = document.getElementById('msgInput');
  if (!input) return;

  const autoGrow = () => {
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
  };

  input.addEventListener('input', autoGrow);

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      sendMessage();
    }
    // Normales Enter/Shift+Enter → Standardverhalten der Textarea (neue Zeile)
  });
})();

async function sendMessage() {
  const input = document.getElementById('msgInput');
  // FIX: Mehrfaches Enter erzeugt sonst viele Leerzeilen → riesige Bubble.
  // Maximal eine Leerzeile zwischen Absätzen bleibt erlaubt.
  let text = input.value.trim().replace(/\n{3,}/g, '\n\n');

  if (text.startsWith(VCTRL)) text = text.slice(VCTRL.length).trim();
  if (!text) return;
  if (CUR_MOOD && !MOOD_RE.test(text)) text = CUR_MOOD + ' ' + text;
  if (CUR_MOOD) pickMood('');
  if (SNAIL_NEXT) { text = '🐌 ' + text; SNAIL_NEXT = false; }

  if (!PARTNER_CODE) {
    console.error('[Chat] Kein Partner ausgewählt!');
    return;
  }

  const st0 = metaOf(PARTNER_CODE);
  if (isDead(st0)) return;
  const plainText = text;
  if (REPLY_TO) { text = '↩ ' + REPLY_TO.excerpt + ' ⟨' + (REPLY_TO.byMe ? 'm' : 'o') + '⟩\n' + text; cancelReply(); }
  if (!st0.heard && (st0.out || 0) >= FIRST_LIMIT) { applyChatState(); return; }
  const myName = PROFILE?.name || CODE;
  const ts = Date.now(); // EIN Timestamp für lokale Bubble + P2P-Ack-Matching

  // Lokal sofort speichern (UX: sofort sichtbar)
  const msgs = await getMessages();
  const msgObj = { from: CODE, fromName: myName, text, ts, status: 'sent' };
  msgs.push(msgObj);
  await saveMessages(msgs);
  await renderMessages(true);
  input.value = '';
  input.style.height = 'auto'; composerSync();
  playMood(parseMood(stripQuoteText(text)).mood, 'out');

  // Priority: P2P → Server Fallback
  // P2P nur nach der ersten Antwort (beide kennen sich) – die erste Runde läuft über den Server (Limits)
  const st1 = metaOf(PARTNER_CODE);
  if (st1.heard && st1.talk && !st1.req && webrtc && typeof webrtc.isConnectedTo === 'function' && webrtc.isConnectedTo(PARTNER_CODE)) {
    try {
      const sent = webrtc.send(text, ts);
      if (sent) {
        console.log('[Chat] Via P2P gesendet');
        updateP2PUI(true, 'P2P Aktiv');
        return; // Ack kommt asynchron über webrtc.onAck rein
      }
    } catch (err) {
      console.error('[Chat] P2P Send Error, fällt auf Server zurück:', err);
    }
  }

  // Fallback zum Server
  try {
    const wire = await e2eWrap(PARTNER_CODE, text);
    const res = await fetch(`${API}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: PARTNER_CODE,
        sender_code: CODE,
        sender_name: myName,
        message: wire,
        spot_type: 'messenger_chat',
        token: TOKEN
        })
    });

    if (!res.ok) {
      console.warn('[Chat] Nachricht nicht gesendet:', res.status, res.statusText);
      const err = await res.json().catch(() => ({}));
      if (err.code === 'closed' || err.code === 'limit' || err.code === 'daily') {
        // abgelehnt → Blase wieder entfernen, Text zurück ins Eingabefeld
        const stillThere = (await getMessages()).filter(m => !(m.from === CODE && m.ts === ts));
        await saveMessages(stillThere);
        if (CURRENT_ROOM) await renderMessages();
        if (err.code === 'closed') setMeta(PARTNER_CODE, { paused: true });
        else if (err.code === 'limit') setMeta(PARTNER_CODE, { out: FIRST_LIMIT });
        if (err.code !== 'closed') { const i = document.getElementById('msgInput'); if (!i.value) i.value = plainText; }
        applyChatState(err.code === 'daily' ? 'Heute hast du schon viele neue Kontakte angeschrieben – bitte später wieder.' : null);
      }
    } else {
      console.log('[Chat] Via Server gesendet');
      updateP2PUI(false, 'Server-Modus');
      {
        const d0 = await res.clone().json().catch(() => ({}));
        const was = metaOf(PARTNER_CODE);
        setMeta(PARTNER_CODE, { req: false, out: d0.pending ? d0.pending.used : 0, talk: was.heard ? true : !!was.talk });
        setClosedByMe(PARTNER_CODE, false);
        applyChatState();
      }

      // "delivered" = Push-Zustellung an den Dienst hat geklappt.
      // KEIN Lesestatus, keine Uhrzeit – nur ob die Benachrichtigung raus ist.
      const data = await res.json().catch(() => ({}));
      if (data.delivered) {
        const current = await getMessages();
        const stored = current.find(m => m.from === CODE && m.ts === ts);
        if (stored) {
          stored.status = 'delivered';
          await saveMessages(current);
          if (CURRENT_ROOM) await renderMessages();
        }
      }
    }
  } catch (e) {
    console.error('[Chat] Netzwerkfehler beim Senden:', e);
    if (e && e.message === 'e2e-needed') toastMsg('🔒 Dein Kontakt muss EinStern erst aktualisieren, damit ihr verschlüsselt schreiben könnt.');
  }
 }

// ── HEADER STATUS UPDATE ──────────────────────────────────────────────────
function updateHeaderStatus(status, isP2P) {
  const el = document.getElementById('headerStatus');
  const indicator = document.getElementById('p2pIndicator');
  
  el.innerHTML = `<span class="p2p-indicator ${isP2P ? 'active' : 'inactive'}"></span>${status}`;
  
  isP2PConnected = isP2P;
}


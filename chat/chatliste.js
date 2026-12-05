// ── NEUER CHAT (Partner per Code hinzufügen) ──────────────────────────────
function showNewChatLayer() {
  document.getElementById('newChatCode').value = '';
  document.getElementById('newChatError').textContent = '';
  document.getElementById('newChatLayer').classList.remove('hidden');
  document.getElementById('newChatCode').focus();
}

function hideNewChatLayer() {
  document.getElementById('newChatLayer').classList.add('hidden');
}

async function startNewChat() {
  const raw = String(document.getElementById('newChatCode').value || '').normalize('NFKC').replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '');
  const errEl = document.getElementById('newChatError');
  errEl.textContent = '';
  let partnerCode = '', partnerName = '', handleUsed = '';
  const looksId = /^[a-z]{3}-?[a-z]{3}$/i.test(raw);

  try {
    if (raw.startsWith('@') || (!looksId && HANDLE_RE.test(raw))) {
      // @Handle → ID auflösen
      const hn = raw.replace(/^@/, '');
      if (!HANDLE_RE.test(hn)) { errEl.textContent = 'Bitte eine ID wie abc-def oder einen @Handle eingeben'; return; }
      const r = await tfetch(`${API}/messenger/handle/${encodeURIComponent(hn)}`);
      if (!r.ok) { errEl.textContent = r.status === 404 ? `Keinen Handle @${hn} gefunden` : r.status === 429 ? 'Zu viele Anfragen – gleich nochmal versuchen' : 'Server gerade nicht erreichbar'; return; }
      const j = await r.json();
      partnerCode = j.code; partnerName = j.name || j.handle; handleUsed = j.handle;
      if (partnerCode === CODE) { errEl.textContent = 'Das ist dein eigener Handle'; return; }
    } else {
      partnerCode = normId(raw);
      if (!/^[a-z]{6}$/.test(partnerCode)) { errEl.textContent = 'Bitte eine ID wie abc-def oder einen @Handle eingeben'; return; }
      if (partnerCode === CODE) { errEl.textContent = 'Das ist deine eigene ID'; return; }
      // Öffentlicher Profil-Check – existiert der Code überhaupt?
      const res = await tfetch(`${API}/profile/${partnerCode}?spot=messenger`);
      if (!res.ok) {
        errEl.textContent = res.status === 404 ? 'Keine Person mit dieser ID gefunden' : 'Server gerade nicht erreichbar';
        return;
      }
      const profile = await res.json();
      partnerName = profile.name || partnerCode;
    }

    hideNewChatLayer();
    addContact(partnerCode, partnerName);
    if (handleUsed) setMeta(partnerCode, { h: handleUsed });

    const room = [CODE, partnerCode].sort().join('-');
    await openChat(room, partnerCode, partnerName);
  } catch (e) {
    console.error('[NewChat]', e);
    errEl.textContent = 'Keine Verbindung – ID konnte nicht geprüft werden';
  }
}

// ── EINLADUNG (Link ?Name oder ?add=…): zeigt, wer einlädt; Annehmen = Kontakt bestätigen und Chat öffnen ──
let INV = null;
function hideInvite() { document.getElementById('inviteLayer').classList.add('hidden'); INV = null; }
async function showInvite(kind, val, von) {
  const $ = id => document.getElementById(id);
  INV = null;
  $('invTitle').textContent = 'Einladung'; $('invWho').classList.add('hidden'); $('invErr').textContent = '';
  $('invText').textContent = 'Einladung wird geladen …'; $('invYes').disabled = true; $('invYes').textContent = '✨ Annehmen';
  const vn = $('invVon'); if (von) { vn.textContent = '🤝 Empfohlen von @' + von; vn.classList.remove('hidden'); } else vn.classList.add('hidden');
  $('inviteLayer').classList.remove('hidden');
  try {
    let code = '', name = '', handle = '';
    if (kind === 'h') {
      const r = await tfetch(`${API}/messenger/handle/${encodeURIComponent(val)}`);
      if (!r.ok) { $('invTitle').textContent = 'Einladung nicht gefunden'; $('invText').textContent = r.status === 404 ? `Zu @${val} gibt es keinen Kurzlink (mehr). Frag, ob der Link noch stimmt.` : 'Server gerade nicht erreichbar – bitte gleich nochmal versuchen.'; return; }
      const j = await r.json(); code = j.code; name = j.name || j.handle; handle = j.handle;
    } else {
      code = normId(val);
      const r = await tfetch(`${API}/profile/${code}?spot=messenger`);
      if (!r.ok) { $('invTitle').textContent = 'Einladung nicht gefunden'; $('invText').textContent = r.status === 404 ? 'Zu dieser ID gibt es kein Profil (mehr).' : 'Server gerade nicht erreichbar – bitte gleich nochmal versuchen.'; return; }
      const j = await r.json(); name = j.name || code;
    }
    if (code === CODE) { $('invTitle').textContent = 'Das ist dein eigener Link'; $('invText').textContent = 'Schick ihn an Freunde – wer ihn öffnet, kann dir schreiben.'; return; }
    INV = { code, name, handle };
    const known = !!getContacts()[code];
    $('invWho').classList.remove('hidden'); $('invAv').textContent = (name || '?').trim().charAt(0).toUpperCase();
    $('invName').textContent = name; $('invHd').textContent = handle ? '@' + handle : fmtId(code);
    $('invTitle').textContent = known ? 'Ihr seid schon verbunden' : name + ' lädt dich ein';
    $('invText').textContent = known ? 'Du hast schon einen Chat mit diesem Kontakt.' : 'Wenn du annimmst, öffnet sich der Chat mit ' + name + '. Ohne Nummer, ohne E-Mail – und du entscheidest, was du schreibst.';
    $('invYes').textContent = known ? '💬 Chat öffnen' : '✨ Annehmen'; $('invYes').disabled = false;
  } catch (e) { $('invTitle').textContent = 'Keine Verbindung'; $('invText').textContent = 'Die Einladung konnte nicht geprüft werden – bitte gleich nochmal versuchen.'; }
}
async function acceptInvite() {
  if (!INV) return;
  const { code, name, handle } = INV;
  document.getElementById('inviteLayer').classList.add('hidden'); INV = null;
  addContact(code, name);
  if (handle) setMeta(code, { h: handle });
  const room = [CODE, code].sort().join('-');
  await openChat(room, code, name);
}

// ── KONTAKT-ÜBERSICHT: Ring-Tabs (aus nahe.js), Einladen-Seite, Einladen-Karte ──────────────
const CL_TAB_KEY = 'sm_chat_cltab', CL_CARD_KEY = 'sm_chat_invcard', CL_TABS_MIN = 5;
const CL_RINGS = [['Enge Freunde', 0], ['Gute Freunde', 1], ['Bekannte', 2], ['Kontakte', 3]];
let CL_ALL = [], CL_MAP = {};
function getAllChatsCount() { return Object.keys(getContacts()).length; }
function clTab() { return lsGet(CL_TAB_KEY) || 'all'; }
function clSetTab(t) { lsSet(CL_TAB_KEY, t); renderChatList(); }
function clRingMap() { // code → {ring, neu}
  const out = {};
  try {
    const l = EinNahe.rate(einNaheList());
    l.forEach(x => { out[x.code] = { ring: x._ring, neu: x.req || x.d < 14 }; });
  } catch (e) {}
  return out;
}
function clMeUpdate() {
  const b = document.getElementById('clMe'); if (!b) return;
  let m = null; try { m = ownMood(); } catch (e) {}
  b.innerHTML = m ? `<span class="mood-in">${m.em}</span>` : escapeHtml((((PROFILE && PROFILE.name) || '?')[0] || '?').toUpperCase());
  b.style.background = m && typeof moodGrad === 'function' ? moodGrad(m.col) : '';
  b.classList.toggle('mood', !!m);
}
function openMyMood() { showSettings(); hubTab('ich'); setTimeout(() => { const g = document.getElementById('moodGrid'); if (g && g.scrollIntoView) g.scrollIntoView({ block: 'center' }); }, 120); }
function invitePanelHtml(full) {
  const hd = (typeof HD !== 'undefined' && HD && HD.handle) || '';
  const link = hd ? handleLink(hd).replace(/^https?:\/\//, '') : '';
  return `<div class="inv-ico">${full ? '🌌' : '💌'}</div>
    <h2>${full ? 'Noch Stille im Universum' : 'Neue Kontakte einladen'}</h2>
    <p>${full ? 'Lade die ersten Menschen ein – wer deinen Link öffnet, kann dir direkt schreiben. Ohne Nummer, ohne E-Mail.' : 'Wer deinen Link öffnet, kann dir direkt schreiben.'}</p>
    ${hd ? `<div class="inv-link" onclick="copyHandleLink()" title="Antippen zum Kopieren">${escapeHtml(link)}</div>
      <button class="primary-btn" onclick="shareHandle()">💌 Link teilen</button>`
    : `<label for="invHdIn">Dein @Name – dein Kurzlink</label>
      <input type="text" id="invHdIn" maxlength="21" placeholder="@${escapeHtml(hdSlug((PROFILE && PROFILE.name) || '') || 'dein_name')}" autocomplete="off" autocapitalize="none" spellcheck="false" class="inv-in">
      <button class="primary-btn" onclick="invClaim()">✨ Kurzlink sichern</button>`}
    <button type="button" class="ghost-btn" onclick="shareId()">Stattdessen mit ID teilen</button>
    <button type="button" class="ghost-btn" onclick="hideInviteShare();showNewChatLayer()">Ich habe eine ID oder @Name</button>`;
}
async function invClaim() {
  const v = cleanHandleInput(document.getElementById('invHdIn').value) || hdSlug((PROFILE && PROFILE.name) || '');
  const i = document.getElementById('hdInput'); if (i) i.value = '@' + v;
  await claimHandle();
  renderChatList(); renderInviteShareBody();
}
function renderInviteShareBody() { const b = document.getElementById('inviteShareBody'); if (b && !document.getElementById('inviteShareLayer').classList.contains('hidden')) b.innerHTML = invitePanelHtml(false); }
async function showInviteShare() {
  document.getElementById('inviteShareBody').innerHTML = invitePanelHtml(false);
  document.getElementById('inviteShareLayer').classList.remove('hidden');
  await ensureHD(); renderInviteShareBody();
}
function hideInviteShare() { document.getElementById('inviteShareLayer').classList.add('hidden'); }
function clCardHide() { lsSet(CL_CARD_KEY, String(Date.now() + 7 * 864e5)); renderChatList(); }
function renderClCard(n) {
  const el = document.getElementById('clInvite'); if (!el) return;
  const hold = (document.getElementById('backupBar') && !document.getElementById('backupBar').classList.contains('hidden')) || (document.getElementById('comicHint') && !document.getElementById('comicHint').classList.contains('hidden'));
  const snooze = parseInt(lsGet(CL_CARD_KEY) || '0', 10) || 0;
  if (n === 0 || n >= CL_TABS_MIN || hold || Date.now() < snooze) { el.className = 'hidden'; el.innerHTML = ''; return; }
  el.className = 'cl-card';
  el.innerHTML = `<button type="button" class="cl-card-main" onclick="showInviteShare()">➕ Neue Kontakte einladen</button><button type="button" class="cl-card-x" onclick="clCardHide()" aria-label="Für eine Woche ausblenden" title="Eine Woche ausblenden">×</button>`;
}
function renderClTabs(chats) {
  const el = document.getElementById('clTabs'); if (!el) return;
  if (chats.length < CL_TABS_MIN) { el.className = 'cl-tabs hidden'; el.innerHTML = ''; return false; }
  const inTab = (k, c) => k === 'all' ? true : k === 'new' ? c._neu : c._ring === k;
  const cnt = k => chats.filter(c => inTab(k, c)).length, un = k => chats.filter(c => inTab(k, c)).reduce((s, c) => s + (c.unread || 0), 0);
  const tabs = [['all', 'Alle', chats.length, un('all')], ['new', 'Neu', cnt('new'), un('new')]].concat(CL_RINGS.map(([t, k]) => [String(k), t, cnt(k), un(k)])).concat([['inv', '➕ Einladen', 0, 0]]).filter(t => t[0] === 'all' || t[0] === 'inv' || t[2] > 0);
  let cur = clTab(); if (!tabs.some(t => t[0] === cur)) cur = 'all';
  el.className = 'cl-tabs';
  el.innerHTML = tabs.map(t => `<button type="button" class="${t[0] === cur ? 'on' : ''}" data-cltab="${t[0]}">${t[1]}${t[2] && t[0] !== 'all' ? ' <small>' + t[2] + '</small>' : ''}${t[3] ? '<i class="cl-dot">' + (t[3] > 9 ? '9+' : t[3]) + '</i>' : ''}</button>`).join('');
  return cur;
}
document.addEventListener('click', e => { const b = e.target.closest && e.target.closest('[data-cltab]'); if (b) clSetTab(b.dataset.cltab); });

// ── CHAT LIST ─────────────────────────────────────────────────────────────
async function renderChatList() {
  renderClosedList();
  updateBackupBar();
  updateComicHint();
  const container = document.getElementById('chatList');
  if (!CODE) {
    container.innerHTML = '<p class="text-center" style="padding:2rem;color:var(--muted2);">Keine Chats</p>';
    return;
  }
  const contacts = getContacts();
  const seen = getSeen();
  const byRoom = {};
  const metaAll = getMeta();
  for (const [code, name] of Object.entries(contacts)) {
    byRoom[[CODE, code].sort().join('-')] = { partnerCode: code, partnerName: name, lastText: 'Noch keine Nachricht', lastTs: 0, timeStr: '', unread: 0 };
  }
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || !key.startsWith(CHAT_PREFIX)) continue;
    const room = key.slice(CHAT_PREFIX.length);
    const codes = room.split('-');
    if (!codes.includes(CODE)) continue;
    const partnerCode = codes.find(c => c !== CODE);
    if (!partnerCode) continue;
    let msgs = [];
    try { msgs = await decryptLocalData(localStorage.getItem(key)); } catch (e) { msgs = []; }
    if (!Array.isArray(msgs) || !msgs.length) continue;
    const last = msgs[msgs.length - 1];
    const pv = parseMood(stripQuoteText(last.text || ''));
    const pvt = pv.text.length > 30 ? pv.text.slice(0, 30) + '…' : pv.text;
    const prev = (pv.mood !== 'speech' && pv.mood !== 'question' ? MOOD_ICON[pv.mood] + ' ' : '') + pvt;
    const other = [...msgs].reverse().find(m => m.from !== CODE);
    byRoom[room] = {
      partnerCode,
      partnerName: contacts[partnerCode] || (other && other.fromName) || fmtId(partnerCode),
      lastText: prev, lastTs: last.ts,
      unread: msgs.filter(m => m.from !== CODE && (m.ts || 0) > (seen[room] || 0)).length,
      timeStr: new Date(last.ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
    };
  }
  if (SEEN_REPAIRED) { // einmalig: alles, was nur wegen des Fehlers als ungelesen galt, als gelesen setzen
    SEEN_REPAIRED = false;
    const sn = getSeen(), now = Date.now();
    for (const [room, c] of Object.entries(byRoom)) { sn[room] = Math.max(now, c.lastTs || 0); c.unread = 0; }
    lsSet('sm_chat_seen', JSON.stringify(sn));
  }
  const rmap = clRingMap();
  const allChats = Object.entries(byRoom).map(([room, c]) => Object.assign({ room }, c, { _ring: (rmap[c.partnerCode] || { ring: 3 }).ring, _neu: (rmap[c.partnerCode] || { neu: true }).neu })).sort((a, b) => b.lastTs - a.lastTs);
  clMeUpdate();
  renderClCard(allChats.length);
  const curTab = renderClTabs(allChats) || 'all';
  if (curTab === 'inv') { container.innerHTML = `<div class="inv-card cl-panel">${invitePanelHtml(false)}</div>`; ensureHD().then(() => { if (clTab() === 'inv') { const p = container.querySelector('.cl-panel'); if (p) p.innerHTML = invitePanelHtml(false); } }); return; }
  if (!allChats.length) { container.innerHTML = `<div class="inv-card cl-panel">${invitePanelHtml(true)}<p class="inv-id">Deine ID: <b>${fmtId(CODE)}</b></p></div>`; ensureHD().then(() => { if (!getAllChatsCount()) { const p = container.querySelector('.cl-panel'); if (p && !document.activeElement.closest('.cl-panel')) p.innerHTML = invitePanelHtml(true) + `<p class="inv-id">Deine ID: <b>${fmtId(CODE)}</b></p>`; } }); return; }
  const chats = curTab === 'all' ? allChats : allChats.filter(c => curTab === 'new' ? c._neu : String(c._ring) === curTab);
  container.innerHTML = chats.map(c => `
    <div class="chat-item" data-room="${escapeHtml(c.room)}" data-code="${escapeHtml(c.partnerCode)}" data-name="${escapeHtml(c.partnerName)}">
      <div class="avatar${(metaAll[c.partnerCode] || {}).gone ? ' gone' : ''}"${avStyle(c.partnerCode)}>${avInner(c.partnerCode, c.partnerName)}${eggRankKind((metaAll[c.partnerCode] || {}).e || 0) ? `<span class="egg-badge ek-${eggRankKind(metaAll[c.partnerCode].e)}">${EGG_IC[eggRankKind(metaAll[c.partnerCode].e)]}</span>` : ''}</div>
      <div class="chat-info">
        <div class="chat-name">${escapeHtml(c.partnerName)}${(metaAll[c.partnerCode] || {}).ver ? ' <span class="ver-tick" title="Besiegelt">✦</span>' : ''}</div>
        <div class="chat-preview">${((metaAll[c.partnerCode] || {}).vp && ['ask-in', 'judge'].includes(metaAll[c.partnerCode].vp.st)) ? '<span class="chat-tag ver">🔏 Frage wartet</span> ' : ''}${((metaAll[c.partnerCode] || {}).rc || []).length ? '<span class="chat-tag ver">🤝 Empfehlung</span> ' : ''}${((metaAll[c.partnerCode] || {}).gf || []).length ? '<span class="chat-tag ver">🎁 Song</span> ' : ''}${(metaAll[c.partnerCode] || {}).gone ? '<span class="chat-tag gone">🗑 Konto gelöscht</span> ' : (metaAll[c.partnerCode] || {}).paused ? '<span class="chat-tag">⏸ pausiert</span> ' : (metaAll[c.partnerCode] || {}).req ? '<span class="chat-tag req">📨 Anfrage</span> ' : ''}${escapeHtml(c.lastText)}</div>
      </div>
      <div class="chat-meta"><div class="chat-time">${c.timeStr}</div>${c.unread ? `<div class="unread-badge">${c.unread}</div>` : ''}</div>
      <button class="chat-del" data-del="${escapeHtml(c.room)}" aria-label="Kontakt beenden" title="Kontakt beenden">🗑</button>
    </div>`).join('') || `<p class="text-center" style="padding:2rem;color:var(--muted2);">Hier ist gerade niemand.</p>`;
  refreshMoods().catch(() => {});
}
document.addEventListener('click', (e) => {
  const re = e.target.closest && e.target.closest('[data-reopen]');
  if (re) { reopenContact(re.dataset.reopen, re.dataset.name).catch(() => {}); return; }
  const fo = e.target.closest && e.target.closest('[data-forget]');
  if (fo) {
    if (confirm('Aus der Liste entfernen? Der Kontakt bleibt für dich beendet – du kannst ihn nur über seine ID wieder hinzufügen.')) { setClosedByMe(fo.dataset.forget, false); renderClosedList(); }
  }
});
// Kontakt beenden: Verlauf hier löschen; das Gegenüber sieht einen freundlichen Hinweis und kann nicht mehr schreiben.
// Wieder öffnen: einfach selbst eine Nachricht schreiben.
async function deleteChat(room, name, decline) {
  const partner = room.split('-').find(c => c !== CODE);
  const gone = !!metaOf(partner).gone;
  const paused = isDead(metaOf(partner)); // Gegenüber hat selbst beendet oder Konto gelöscht → nur aufräumen
  const label = name || 'diesem Kontakt';
  const q = gone
    ? `Chat mit ${label} löschen? Das Konto wurde gelöscht. Der Verlauf wird auf diesem Gerät entfernt.`
    : paused
    ? `Chat mit ${label} löschen? Der Verlauf wird auf diesem Gerät entfernt.`
    : decline
      ? `Anfrage von ${label} ablehnen? ${label} sieht, dass du den Kontakt nicht weiterführen möchtest, und kann dir nicht mehr schreiben.`
      : `Kontakt mit ${label} beenden? Dein Verlauf wird hier gelöscht. ${label} sieht freundlich, dass du nicht weiterschreiben möchtest, und kann dir nicht mehr schreiben. Du findest den Kontakt unten unter „Beendete Kontakte“ und kannst jederzeit selbst wieder schreiben – dann ist der Chat wieder offen.`;
  if (!confirm(q)) return false;
  if (!paused) {
    try {
      const r = await tfetch(`${API}/messenger/close`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: CODE, token: TOKEN, partner })
      }, 15000);
      if (!r.ok) throw new Error('close ' + r.status);
      setClosedByMe(partner, true, name);
    } catch (e) {
      alert('Kontakt konnte nicht beendet werden – keine Verbindung zum Server. Bitte später erneut versuchen.');
      return false;
    }
  }
  lsDel(CHAT_PREFIX + room);
  imgDeleteRoom(room);
  const c = getContacts(); delete c[partner]; lsSet('sm_chat_contacts', JSON.stringify(c));
  delMeta(partner);
  const sn = getSeen(); delete sn[room]; lsSet('sm_chat_seen', JSON.stringify(sn));
  renderChatList();
  return true;
}
async function declineRequest() {
  if (!CURRENT_ROOM) return;
  if (await deleteChat(CURRENT_ROOM, PARTNER_NAME, true)) goBackToList();
}
// Hinweisleiste im Chat + Eingabe sperren, wenn pausiert / Limit erreicht
function applyChatState(extra) {
  const note = document.getElementById('chatNote'), input = document.getElementById('msgInput');
  const send = document.querySelector('button[onclick="sendMessage()"]'), cam = document.getElementById('imgBtn');
  if (!note || !input || !PARTNER_CODE) return;
  const m = metaOf(PARTNER_CODE), nm = escapeHtml(PARTNER_NAME || fmtId(PARTNER_CODE));
  let html = '', cls = 'hidden', lock = false, ph = 'Nachricht...';
  if (m.gone) {
    html = `🗑 ${nm} hat das Konto gelöscht. Der Chat bleibt hier erhalten – du kannst den Verlauf lesen und ihn selbst löschen. <button class="note-btn" onclick="deleteGoneChat()">Chat löschen</button>`;
    cls = 'chat-note paused'; lock = true; ph = 'Konto gelöscht';
  } else if (m.paused) {
    html = `🕊️ ${nm} möchte den Kontakt gerade nicht weiterführen. Der Chat ist pausiert – du kannst den Verlauf weiterhin lesen.`;
    cls = 'chat-note paused'; lock = true; ph = 'Chat pausiert';
  } else if (m.req) {
    html = `📨 Neue Anfrage von ${nm}. Wenn du antwortest, nimmst du sie an. <button class="note-btn" onclick="declineRequest()">Ablehnen</button>`;
    cls = 'chat-note request';
  } else if (!m.heard && (m.out || 0) >= FIRST_LIMIT) {
    html = `⏳ Du hast ${FIRST_LIMIT} Nachrichten gesendet. Weitere gehen, sobald ${nm} antwortet.`;
    cls = 'chat-note wait'; lock = true; ph = 'Warte auf Antwort…';
  } else if (!m.heard && (m.out || 0) > 0) {
    html = `Nachricht ${m.out} von ${FIRST_LIMIT} – bis ${nm} antwortet, kannst du ${FIRST_LIMIT} Nachrichten schreiben.`;
    cls = 'chat-note wait';
  } else if (getClosedByMe()[PARTNER_CODE]) {
    html = 'Du hattest diesen Kontakt beendet. Sobald du schreibst, ist der Chat wieder offen.';
    cls = 'chat-note wait';
  }
  if (extra) { html = escapeHtml(extra); cls = 'chat-note wait'; }
  note.innerHTML = html; note.className = cls;
  const hav = document.getElementById('headerAvatar'); if (hav) hav.classList.toggle('gone', !!m.gone);
  try { eggBtnUpdate(); } catch (e) {}
  input.disabled = lock; input.placeholder = ph;
  if (send) send.disabled = lock;
  if (cam) cam.disabled = lock;
  { const mic = document.getElementById('micBtn'), att = document.getElementById('attBtn'); if (mic) mic.disabled = lock; if (att) att.disabled = lock; }
  refreshImageState();
}
document.addEventListener('click', (e) => {
  const del = e.target.closest && e.target.closest('.chat-del');
  if (del) {
    e.stopPropagation();
    const it = del.closest('.chat-item');
    deleteChat(del.dataset.del, it && it.dataset.name).catch(() => {});
    return;
  }
  const it = e.target.closest && e.target.closest('.chat-item');
  if (it && it.dataset.room) openChat(it.dataset.room, it.dataset.code, it.dataset.name);
});


// ── BILDER (über den Server, Ende-zu-Ende verschlüsselt, nur an EinStern-Freunde) ──
const IMG_DB = 'SpotChatImg';
function imgDb() {
  return new Promise((res, rej) => {
    const q = indexedDB.open(IMG_DB, 1);
    q.onupgradeneeded = () => q.result.createObjectStore('img');
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
function imgKey(room, iid) { return `${CODE}|${room}|${iid}`; }
async function imgPut(room, iid, dataUrl) {
  const enc = await encryptLocalData(dataUrl);
  const db = await imgDb();
  await new Promise((res, rej) => { const t = db.transaction('img', 'readwrite'); t.objectStore('img').put(enc, imgKey(room, iid)); t.oncomplete = res; t.onerror = () => rej(t.error); });
  db.close();
}
async function imgGet(room, iid) {
  try {
    const db = await imgDb();
    const enc = await new Promise((res) => { const g = db.transaction('img').objectStore('img').get(imgKey(room, iid)); g.onsuccess = () => res(g.result); g.onerror = () => res(null); });
    db.close();
    return enc ? await decryptLocalData(enc) : null;
  } catch (e) { return null; }
}
async function imgDeleteRoom(room) {
  try {
    const db = await imgDb(); const prefix = `${CODE}|${room}|`;
    await new Promise((res) => {
      const t = db.transaction('img', 'readwrite'), st = t.objectStore('img');
      st.openKeyCursor().onsuccess = (e) => { const c = e.target.result; if (c) { if (String(c.key).startsWith(prefix)) st.delete(c.key); c.continue(); } };
      t.oncomplete = res; t.onerror = res;
    });
    db.close();
  } catch (e) {}
}
function imgDeleteAll() { try { indexedDB.deleteDatabase(IMG_DB); } catch (e) {} }

// Bilder gehen über den Server, Ende-zu-Ende verschlüsselt – nur an EinStern-Freunde, auch wenn diese offline sind
function canSendImage() {
  const m = metaOf(PARTNER_CODE);
  return !!(PARTNER_CODE && !isDead(m) && !m.req && m.heard && m.ver);
}
function refreshImageState() {
  const btn = document.getElementById('imgBtn'), hint = document.getElementById('imgHint');
  if (!btn || !hint) return;
  const on = canSendImage();
  const mm = metaOf(PARTNER_CODE);
  btn.classList.toggle('on', on);
  const mic = document.getElementById('micBtn'); if (mic) mic.classList.toggle('on', on);
  hint.className = 'img-hint ' + (on ? 'on' : 'off');
  if (on) { hint.textContent = '📷 Bilder an deinen EinStern-Freund – verschlüsselt, auch wenn er offline ist'; return; }
  hint.textContent = mm.gone ? '📷 Konto gelöscht'
    : mm.paused ? '📷 Chat pausiert'
    : (mm.req || !mm.heard) ? '📷 Bilder gehen erst, nachdem dein Kontakt geantwortet hat'
    : '📷 Bilder gehen nach der Besiegelung (🔏 oben im Chat) – dann auch an Offline-Kontakte';
}
let CHAT_OPENED_AT = 0;
setInterval(refreshImageState, 1500);

// ── Schlüssel für Bilder (Ende-zu-Ende): ECDH P-256, nur der öffentliche Teil liegt auf dem Server ──
const ECDH_KEY = 'sm_chat_ecdh', PUBPUB_KEY = 'sm_chat_pubpub', IMG_MARK = '🖼IMG|';
let _ecdh = null; const PARTNER_KEYS = new Map();
async function myEcdh() {
  if (_ecdh) return _ecdh;
  let jw = null; try { jw = JSON.parse(lsGet(ECDH_KEY) || 'null'); } catch (e) {}
  if (!jw || !jw.priv || !jw.pub) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    jw = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: await crypto.subtle.exportKey('jwk', kp.publicKey) };
    lsSet(ECDH_KEY, JSON.stringify(jw)); // Teil der Sicherung → Schlüssel zieht beim Geräte-Umzug mit
  }
  const priv = await crypto.subtle.importKey('jwk', jw.priv, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  _ecdh = { priv, pub: { kty: 'EC', crv: 'P-256', x: jw.pub.x, y: jw.pub.y } };
  return _ecdh;
}
const imgHdr = () => ({ 'x-spotme-code': CODE, 'x-spotme-token': TOKEN });
let PUB_DONE = false;
async function publishPub(force) {
  if (!CODE || !TOKEN || !window.crypto || !crypto.subtle) return;
  try {
    const k = await myEcdh(), pub = JSON.stringify(k.pub), fp = CODE + '|' + pub;
    const lastPub = Number(lsGet('sm_chat_pubpub_ts') || 0);
    if (!force && PUB_DONE) return; // bei JEDEM App-Start neu melden (nicht nur 1×/Tag): heilt veraltete/verlorene Server-Einträge
    const r = await tfetch(`${API}/messenger/pubkey`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...imgHdr() }, body: JSON.stringify({ pub, e2e: 1 }) });
    if (r.ok && CODE && lsGet('sm_chat_code') === CODE) { PUB_DONE = true; lsSet(PUBPUB_KEY, fp); lsSet('sm_chat_pubpub_ts', String(Date.now())); }
  } catch (e) {}
}
const PARTNER_E2E = new Map();
async function sharedKeyWith(partner, refetch, salt) {
  let pub = refetch ? null : PARTNER_KEYS.get(partner);
  if (!pub) {
    let r = await tfetch(`${API}/messenger/pubkey/${partner}`, { headers: imgHdr() });
    if (r.status === 403) { await syncVerified(true); r = await tfetch(`${API}/messenger/pubkey/${partner}`, { headers: imgHdr() }); } // Server kennt die Besiegelung evtl. noch nicht (ältere Profile) → melden, nochmal versuchen
    if (r.status === 404) throw new Error('nokey');
    if (r.status === 403) throw new Error('unverified');
    if (!r.ok) throw new Error('net');
    const j = await r.json(); pub = JSON.parse(j.pub); PARTNER_KEYS.set(partner, pub); PARTNER_E2E.set(partner, Number(j.e2e) >= 1); e2eTofu(partner, pub);
  }
  const me = await myEcdh();
  const pk = await crypto.subtle.importKey('jwk', pub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: pk }, me.priv, 256);
  const hk = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const te = new TextEncoder();
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(salt || 'spotme-img-v1'), info: te.encode([CODE, partner].sort().join('|')) },
    hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
// Sicherheitsnummer: beide sehen dieselbe Zahl, wenn niemand Schlüssel getauscht hat → am Telefon/persönlich vergleichen
async function safetyNumber(partner) {
  let pub = PARTNER_KEYS.get(partner);
  if (!pub) {
    const r = await tfetch(`${API}/messenger/pubkey/${partner}`, { headers: imgHdr() });
    if (!r.ok) return null;
    pub = JSON.parse((await r.json()).pub); PARTNER_KEYS.set(partner, pub);
  }
  const me = await myEcdh();
  const parts = [[CODE, me.pub], [partner, pub]].sort((a, b) => a[0] < b[0] ? -1 : 1).map(p => p[0] + ':' + p[1].x + '.' + p[1].y);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|'))));
  const g = []; for (let i = 0; i < 5; i++) g.push(String(((h[4*i]<<24|h[4*i+1]<<16|h[4*i+2]<<8|h[4*i+3])>>>0) % 100000).padStart(5, '0'));
  const num = g.join(' ');
  const k = 'sm_chat_pk_' + partner, cur = pub.x + '.' + pub.y, old = lsGet(k);
  const changed = !!old && old !== cur; lsSet(k, cur);
  return { num, changed };
}
async function keyResync() {
  try { PARTNER_KEYS.clear(); PUB_DONE = false; await publishPub(true); toastMsg('🔑 Schlüssel neu gemeldet – Nummer wird neu berechnet'); } catch (e) { toastMsg('🔑 Gerade nicht möglich'); }
  fillSafety();
}
async function fillSafety() {
  const el = document.getElementById('vcSafe'); if (!el) return;
  try {
    const r = await safetyNumber(PARTNER_CODE);
    if (!r) { el.textContent = 'Sicherheitsnummer erscheint, sobald dein Kontakt die neue Version geöffnet hat.'; return; }
    el.innerHTML = (r.changed ? '<span class="vc-note">⚠ Der Schlüssel von ' + escapeHtml(PARTNER_NAME || 'deinem Kontakt') + ' hat sich geändert (neues Gerät?). Nummer unbedingt vergleichen!</span><br>' : '') + '🔐 Sicherheitsnummer: <b>' + r.num + '</b><br><small>Muss bei euch beiden gleich sein – vergleicht sie am Telefon oder persönlich. Dann sind Bilder sicher vor dem Server.</small>';
  } catch (e) { el.textContent = ''; }
}
function dataUrlToBytes(u) { const b = atob(u.slice(u.indexOf(',') + 1)); const a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
function bytesToDataUrl(a) { let s = ''; for (let i = 0; i < a.length; i += 8192) s += String.fromCharCode.apply(null, a.subarray(i, i + 8192)); return 'data:image/jpeg;base64,' + btoa(s); }
async function encryptImage(partner, dataUrl) {
  const key = await sharedKeyWith(partner, true); // beim Senden immer frischen Schlüssel des Kontakts holen (nie veralteten Zwischenspeicher)
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, dataUrlToBytes(dataUrl)));
  const out = new Uint8Array(12 + ct.length); out.set(iv, 0); out.set(ct, 12);
  return out;
}
async function decryptBytes(partner, blob) {
  const go = async (refetch) => {
    const key = await sharedKeyWith(partner, refetch);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: blob.slice(0, 12) }, key, blob.slice(12)));
  };
  try { return await go(false); } catch (e) { return await go(true); } // Schlüssel evtl. neu (Gerätewechsel des Kontakts)
}
async function decryptImage(partner, blob) { return bytesToDataUrl(await decryptBytes(partner, blob)); }
async function encryptBytes(partner, bytes) {
  const key = await sharedKeyWith(partner, true); // beim Senden immer frischen Schlüssel des Kontakts holen (nie veralteten Zwischenspeicher)
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
  const out = new Uint8Array(12 + ct.length); out.set(iv, 0); out.set(ct, 12);
  return out;
}

let PICKED_IMG = null;
function pickImage() {
  if (!canSendImage()) {
    const h = document.getElementById('imgHint');
    refreshImageState();
    h.className = 'img-hint warn';
    return;
  }
  document.getElementById('imgFile').click();
}
// Bild verkleinern: längste Seite 1280 px, JPEG – das Neuzeichnen entfernt alle Foto-Metadaten (z. B. GPS)
async function shrinkImage(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const k = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(bmp.width * k)); cv.height = Math.max(1, Math.round(bmp.height * k));
  cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
  if (bmp.close) bmp.close();
  let q = 0.82, url = cv.toDataURL('image/jpeg', q);
  while (url.length > 420000 && q > 0.35) { q -= 0.1; url = cv.toDataURL('image/jpeg', q); }
  return url;
}
async function onImagePicked(input) {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  try {
    PICKED_IMG = await shrinkImage(f);
    document.getElementById('imgPreview').src = PICKED_IMG;
    document.getElementById('imgPreviewMsg').textContent = '';
    document.getElementById('imgSendBtn').disabled = false;
    document.getElementById('imgPreviewLayer').classList.remove('hidden');
  } catch (e) { alert('Dieses Bild konnte nicht gelesen werden.'); }
}
function closeImgPreview() { PICKED_IMG = null; document.getElementById('imgPreviewLayer').classList.add('hidden'); }

const IMG_ERR = {
  nokey: 'Dein Kontakt muss den Messenger einmal öffnen (neue Version), dann geht es.',
  unverified: 'Bilder gehen nur an EinStern-Freunde.',
  size: 'Das Bild ist zu groß.',
  daily: 'Heute hast du schon viele Bilder gesendet – bitte später wieder.',
  pending: 'Dein Kontakt hat noch zu viele ungeöffnete Bilder. Bitte später erneut.',
  gone: 'Dieses Konto gibt es nicht mehr.',
  closed: 'Der Chat wurde beendet.',
  net: 'Keine Verbindung – Bild nicht gesendet. Bitte erneut versuchen.'
};
async function sendPickedImage() {
  const dataUrl = PICKED_IMG, room = CURRENT_ROOM, partner = PARTNER_CODE;
  if (!dataUrl || !room || !partner) return;
  const msgEl = document.getElementById('imgPreviewMsg'), btn = document.getElementById('imgSendBtn');
  if (!canSendImage()) { msgEl.textContent = IMG_ERR.unverified; return; }
  btn.disabled = true; msgEl.textContent = 'Verschlüssele und sende …';
  const ts = Date.now();
  try {
    const blob = await encryptImage(partner, dataUrl);
    const up = await tfetch(`${API}/messenger/image/${partner}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...imgHdr() }, body: blob }, 60000);
    if (!up.ok) { const e = await up.json().catch(() => ({})); throw new Error(e.code || 'net'); }
    const { id } = await up.json();
    const res = await tfetch(`${API}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: partner, sender_code: CODE, sender_name: PROFILE?.name || CODE, message: IMG_MARK + id + '|' + ts, spot_type: 'messenger_chat', token: TOKEN }) }, 30000);
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      fetch(`${API}/messenger/image/${id}`, { method: 'DELETE', headers: imgHdr() }).catch(() => {});
      if (e.code === 'closed') setMeta(partner, { paused: true });
      throw new Error(e.code || 'net');
    }
    const d = await res.json().catch(() => ({}));
    await imgPut(room, id, dataUrl);
    const msgs = await loadRoomMessages(room);
    msgs.push({ from: CODE, fromName: PROFILE?.name || CODE, kind: 'image', iid: id, text: '📷 Bild', ts, status: d.delivered ? 'delivered' : 'sent' });
    await saveRoomMessages(room, msgs);
    closeImgPreview();
    if (room === CURRENT_ROOM) await renderMessages(true);
    renderChatList();
  } catch (e) {
    msgEl.textContent = IMG_ERR[e.message] || IMG_ERR.net;
    btn.disabled = false;
  }
}

// ── SPRACHNACHRICHTEN (🎤): Aufnahme per Tipp, ≤60 s, über dieselbe verschlüsselte Server-Route wie Bilder, nur an EinStern-Freunde ──
const VOX_MARK = '🎤VOX|', VOX_MAX_S = 60;
const VOX_TYPES = [['audio/mp4;codecs=mp4a.40.2', 1], ['audio/mp4', 1], ['audio/webm;codecs=opus', 2], ['audio/webm', 2], ['audio/ogg;codecs=opus', 3]];
const VOX_MIME = { 1: 'audio/mp4', 2: 'audio/webm', 3: 'audio/ogg' };
const VOX = { rec: null, stream: null, chunks: [], t0: 0, timer: null, type: 1, busy: false, send: false, room: null, partner: null };
function voxToDataUrl(bytes) {
  const mime = VOX_MIME[bytes[0]] || 'audio/webm', a = bytes.subarray(1); let s = '';
  for (let i = 0; i < a.length; i += 8192) s += String.fromCharCode.apply(null, a.subarray(i, i + 8192));
  return 'data:' + mime + ';base64,' + btoa(s);
}
const voxFmt = (sec) => { sec = Math.max(0, Math.round(sec || 0)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); };
function voxPick() { if (!window.MediaRecorder) return null; for (const [m, t] of VOX_TYPES) { try { if (MediaRecorder.isTypeSupported(m)) return { mime: m, type: t }; } catch (e) {} } return null; }
async function voxStart() {
  if (VOX.rec || VOX.busy) return;
  if (!canSendImage()) { toastMsg('🎤 Sprachnachrichten gehen nur an EinStern-Freunde (🔏 oben im Chat)'); return; }
  const pick = voxPick(); if (!pick || !navigator.mediaDevices) { toastMsg('🎤 Dieses Gerät kann keine Sprachnachrichten aufnehmen'); return; }
  VOX.busy = true;
  try {
    try { blowStop(); } catch (e) {}
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const rec = new MediaRecorder(stream, { mimeType: pick.mime, audioBitsPerSecond: 24000 });
    VOX.chunks = []; rec.ondataavailable = (e) => { if (e.data && e.data.size) VOX.chunks.push(e.data); };
    rec.onstop = voxFinish;
    Object.assign(VOX, { rec, stream, type: pick.type, room: CURRENT_ROOM, partner: PARTNER_CODE, t0: Date.now(), send: false });
    rec.start(1000);
    document.getElementById('voxBar').classList.remove('hidden'); document.getElementById('voxTime').textContent = '0:00';
    VOX.timer = setInterval(() => {
      const el = (Date.now() - VOX.t0) / 1000; document.getElementById('voxTime').textContent = voxFmt(el);
      if (el >= VOX_MAX_S) voxStop(true);
    }, 200);
  } catch (e) { toastMsg('🎤 Kein Zugriff auf das Mikrofon'); voxCleanup(); }
  finally { VOX.busy = false; }
}
function voxStop(send) {
  if (!VOX.rec) return;
  VOX.send = !!send; clearInterval(VOX.timer);
  try { VOX.rec.stop(); } catch (e) { voxCleanup(); }
}
function voxCancel() { voxStop(false); }
function voxCleanup() {
  clearInterval(VOX.timer);
  try { if (VOX.stream) VOX.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
  VOX.rec = null; VOX.stream = null;
  const bar = document.getElementById('voxBar'); if (bar) bar.classList.add('hidden');
  if (CURRENT_ROOM) { try { blowStart(); } catch (e) {} }
}
async function voxFinish() {
  const { send, room, partner, type, chunks } = { send: VOX.send, room: VOX.room, partner: VOX.partner, type: VOX.type, chunks: VOX.chunks };
  const dur = Math.min(VOX_MAX_S, Math.round((Date.now() - VOX.t0) / 1000));
  voxCleanup();
  if (!send || !room || !partner) return;
  if (dur < 1) { toastMsg('🎤 Zu kurz'); return; }
  try {
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    if (!bytes.length) throw new Error('net');
    if (bytes.length + 1 > 420000) throw new Error('size');
    const payload = new Uint8Array(bytes.length + 1); payload[0] = type; payload.set(bytes, 1);
    toastMsg('🎤 Sende …');
    const ts = Date.now();
    const up = await tfetch(`${API}/messenger/image/${partner}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...imgHdr() }, body: await encryptBytes(partner, payload) }, 60000);
    if (!up.ok) { const e = await up.json().catch(() => ({})); throw new Error(e.code || 'net'); }
    const { id } = await up.json();
    const res = await tfetch(`${API}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: partner, sender_code: CODE, sender_name: PROFILE?.name || CODE, message: VOX_MARK + id + '|' + dur + '|' + ts, spot_type: 'messenger_chat', token: TOKEN }) }, 30000);
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      fetch(`${API}/messenger/image/${id}`, { method: 'DELETE', headers: imgHdr() }).catch(() => {});
      if (e.code === 'closed') setMeta(partner, { paused: true });
      throw new Error(e.code || 'net');
    }
    const d = await res.json().catch(() => ({}));
    await imgPut(room, id, voxToDataUrl(payload));
    const msgs = await loadRoomMessages(room);
    msgs.push({ from: CODE, fromName: PROFILE?.name || CODE, kind: 'voice', iid: id, dur, text: '🎤 Sprachnachricht', ts, status: d.delivered ? 'delivered' : 'sent' });
    await saveRoomMessages(room, msgs);
    if (room === CURRENT_ROOM) await renderMessages(true);
    renderChatList();
  } catch (e) { toastMsg('🎤 ' + (IMG_ERR[e.message] || IMG_ERR.net).replace('Bild nicht gesendet', 'Nachricht nicht gesendet').replace(/Bilder|Bild/g, 'Sprachnachricht')); }
}
const MEDIA_WHY = { local: 'lokal nicht gespeichert', '404': 'war auf dem Server nicht mehr da', key: 'Schlüssel passt nicht – beide Chat neu öffnen/besiegeln', nokey: 'Schlüssel des Absenders fehlt', unverified: 'nicht besiegelt', net: 'Netzfehler beim Abholen' };
const whyText = (e) => e ? ' (' + (MEDIA_WHY[e] || (String(e).startsWith('net:') ? 'Netzfehler ' + String(e).slice(4) : String(e).startsWith('http') ? 'Serverfehler ' + String(e).slice(4) : e)) + ')' : '';
function voxHtml(m) {
  return `<div class="vox" data-err="${escapeHtml(m.err || '')}" data-iid="${escapeHtml(m.iid)}" data-dur="${+m.dur || 0}"><button class="vox-play" type="button" aria-label="Abspielen">▶</button><div class="vox-track"><i></i></div><span class="vox-t">${voxFmt(m.dur)}</span></div>`;
}
async function hydrateVoice(container) {
  for (const el of container.querySelectorAll('.vox:not([data-done])')) {
    el.dataset.done = '1';
    const url = await imgGet(container.dataset.room, el.dataset.iid);
    if (url) el._url = url; else el.replaceWith(Object.assign(document.createElement('span'), { textContent: '🎤 Sprachnachricht nicht angekommen' + whyText(el.dataset.err || 'local'), className: 'img-gone' }));
  }
}
let VOXA = null, VOXEL = null;
function voxReset(el) { if (!el) return; const b = el.querySelector('.vox-play'), i = el.querySelector('.vox-track i'); if (b) b.textContent = '▶'; if (i) i.style.width = '0'; }
document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('.vox-play'); if (!b) return;
  const el = b.closest('.vox'); if (!el || !el._url) return;
  if (VOXA && VOXEL === el) { if (VOXA.paused) { VOXA.play().catch(() => {}); b.textContent = '⏸'; } else { VOXA.pause(); b.textContent = '▶'; } return; }
  if (VOXA) { try { VOXA.pause(); } catch (e2) {} voxReset(VOXEL); }
  const a = new Audio(el._url); VOXA = a; VOXEL = el;
  const dur = +el.dataset.dur || 0, bar = el.querySelector('.vox-track i');
  a.ontimeupdate = () => { const d = (isFinite(a.duration) && a.duration > 0) ? a.duration : dur; if (d) bar.style.width = Math.min(100, a.currentTime / d * 100) + '%'; };
  a.onended = () => { voxReset(el); VOXA = null; VOXEL = null; };
  a.onerror = () => { voxReset(el); VOXA = null; VOXEL = null; toastMsg('🎤 Konnte nicht abgespielt werden'); };
  a.play().then(() => { b.textContent = '⏸'; }).catch(() => { voxReset(el); toastMsg('🎤 Konnte nicht abgespielt werden'); });
});
document.addEventListener('visibilitychange', () => { if (document.hidden && VOX.rec) voxCancel(); });

// Bild vom Server abholen, entschlüsseln und lokal speichern. → 'ok' | 'gone' | 'retry'
const IMG_RETRY = new Map();
const MEDIA_INFLIGHT = new Set();
// Poll und Long-Poll können dieselbe Nachricht gleichzeitig bearbeiten: zweiter Lauf fände den Blob schon gelöscht (404) und würde einen Platzhalter anlegen
async function receiveServerImage(m, room) {
  if (MEDIA_INFLIGHT.has(m.id)) return 'retry';
  MEDIA_INFLIGHT.add(m.id);
  try { return await receiveServerImageRun(m, room); } finally { MEDIA_INFLIGHT.delete(m.id); }
}
async function receiveServerImageRun(m, room) {
  const mt = String(m.message).match(/^(?:🖼IMG\|([a-f0-9]{32})\|\d+|🎤VOX\|([a-f0-9]{32})\|(\d+)\|\d+)$/);
  if (!mt) return 'gone';
  const id = mt[1] || mt[2], vox = !!mt[2], vdur = Math.min(60, +mt[3] || 0);
  const msgs = await loadRoomMessages(room);
  if (msgs.some(e => e.sid === m.id || e.iid === id)) return 'ok';
  let status = 'gone', stored = false, why = '';
  try {
    const r = await tfetch(`${API}/messenger/image/${id}`, { headers: imgHdr() }, 60000);
    if (r.status === 404) { status = 'gone'; why = '404'; }
    else if (!r.ok) { status = 'retry'; why = 'http' + r.status; }
    else {
      const dataUrl = vox ? voxToDataUrl(await decryptBytes(m.sender_code, new Uint8Array(await r.arrayBuffer()))) : await decryptImage(m.sender_code, new Uint8Array(await r.arrayBuffer()));
      await imgPut(room, id, dataUrl); stored = true; status = 'ok';
      fetch(`${API}/messenger/image/${id}`, { method: 'DELETE', headers: imgHdr() }).catch(() => {});
    }
  } catch (e) { why = (e && (e.message === 'nokey' || e.message === 'unverified')) ? e.message : (e && e.name === 'OperationError') ? 'key' : 'net:' + String((e && (e.name || e.message)) || '?').slice(0, 24); status = (e && (e.message === 'nokey' || e.message === 'unverified')) ? 'gone' : (e && e.name === 'OperationError') ? 'gone' : 'retry'; }
  if (status === 'retry') {
    const n = (IMG_RETRY.get(m.id) || 0) + 1; IMG_RETRY.set(m.id, n);
    if (n < 6) return 'retry';
    status = 'gone'; why = why || 'net';
  }
  if (!stored && status !== 'gone') return status;
  const cur = await loadRoomMessages(room);
  cur.push(vox ? { from: m.sender_code, fromName: m.sender_name, kind: 'voice', iid: id, dur: vdur, sid: m.id, text: '🎤 Sprachnachricht', ts: new Date(m.created_at).getTime(), ...(stored ? {} : { err: why || 'gone' }) }
    : { from: m.sender_code, fromName: m.sender_name, kind: 'image', iid: id, sid: m.id, text: '📷 Bild', ts: new Date(m.created_at).getTime(), ...(stored ? {} : { err: why || 'gone' }) });
  await saveRoomMessages(room, cur);
  return 'ok';
}

// Bild per P2P angekommen
async function onImageReceived(img) {
  const room = [CODE, img.from].sort().join('-');
  if (!acceptP2PFrom(img.from)) return;
  if (img.fromName) addContact(img.from, img.fromName);
  setMeta(img.from, { heard: true, out: 0 });
  await imgPut(room, img.id, img.dataUrl);
  const msgs = await loadRoomMessages(room);
  if (!msgs.some(m => m.iid === img.id)) {
    msgs.push({ from: img.from, fromName: img.fromName, kind: 'image', iid: img.id, text: '📷 Bild', ts: img.ts || Date.now() });
    await saveRoomMessages(room, msgs);
  }
  if (room === CURRENT_ROOM) { markSeen(room); await renderMessages(true); }
  renderChatList();
}

// Bilder in den Blasen nachladen (empfangene erst unscharf, Tippen zeigt sie)
async function hydrateImages(container) {
  const nodes = container.querySelectorAll('img[data-iid]:not([data-done])');
  for (const el of nodes) {
    el.dataset.done = '1';
    const url = await imgGet(container.dataset.room, el.dataset.iid);
    if (url) el.src = url; else el.replaceWith(Object.assign(document.createElement('span'), { textContent: '🖼 Bild nicht angekommen' + whyText(el.dataset.err || 'local'), className: 'img-gone' }));
  }
}
document.addEventListener('click', (e) => {
  const im = e.target.closest && e.target.closest('img.chat-img');
  if (!im || !im.src) return;
  if (im.classList.contains('blur')) { im.classList.remove('blur'); return; }
  document.getElementById('imgView').src = im.src;
  document.getElementById('imgViewLayer').classList.remove('hidden');
});


// ══ Text Ende-zu-Ende (ab chat-v1.0.105) ══
// Wire: '🔒E2|' + base64url(iv(12) ‖ AES-GCM(Text)), Schlüssel = ECDH→HKDF (Salz 'spotme-txt-v1'), AAD = 'Absender>Empfänger'.
// Übergang: verschlüsselt wird, sobald der Kontakt "kann E2E" meldet (Server-Flag e2e). Danach nie wieder Klartext an ihn (meta.e2e).
// E2E_ENFORCE = true: Klartext-Rückweg ist aus (seit dem Rollout). Kontakte mit alter Version bekommen nichts, bis sie aktualisieren.
const E2_MARK = '🔒E2|', E2_SALT = 'spotme-txt-v1', E2E_ENFORCE = true;
const E2_CAPNO = new Map(), E2_FAIL = new Map();
function e2b64(u8) { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function e2unb64(t) { t = String(t).replace(/-/g, '+').replace(/_/g, '/'); while (t.length % 4) t += '='; const b = atob(t), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
// gleiche Bereinigung wie früher der Server (Links/E-Mails raus, 280 Zeichen), damit sich für den Empfänger nichts ändert
function e2eClean(text) {
  const core = (t, max) => String(t).replace(/https?:\/\/\S+/gi, '[Link entfernt]').replace(/\S+@\S+\.\S+/gi, '[E-Mail entfernt]').slice(0, max).trim();
  const q = String(text).match(/^↩ ([^\n]{0,100}?) ⟨([mo])⟩\n([\s\S]*)$/);
  if (q) { const b = core(q[3], 280); return b ? '↩ ' + core(q[1], 80) + ' ⟨' + q[2] + '⟩\n' + b : ''; }
  return String(text).startsWith('🔏') ? String(text).slice(0, 600) : core(text, 280);
}
// Schlüssel-Wechsel beim Kontakt (Vertrauen beim ersten Mal, Warnung bei Änderung)
function e2eTofu(partner, pub) {
  try {
    const k = 'sm_chat_pkt_' + partner, cur = pub.x + '.' + pub.y, old = lsGet(k);
    if (old && old !== cur) { setMeta(partner, { kchg: true }); toastMsg('⚠ Der Schlüssel von ' + ((getContacts()[partner]) || 'deinem Kontakt') + ' hat sich geändert (neues Gerät?). Bei Zweifel: Sicherheitsnummer vergleichen.'); }
    lsSet(k, cur);
  } catch (e) {}
}
async function e2eWrap(partner, text) {
  if (!window.crypto || !crypto.subtle) { if (E2E_ENFORCE) throw new Error('e2e-needed'); return text; }
  const mm = metaOf(partner);
  let cap = mm.e2e === 1;
  if (!cap && Date.now() - (E2_CAPNO.get(partner) || 0) > 600000) {
    try { await sharedKeyWith(partner, true, E2_SALT); cap = PARTNER_E2E.get(partner) === true; }
    catch (e) { if (e.message === 'net') throw e; }
    if (!cap) E2_CAPNO.set(partner, Date.now());
  }
  if (!cap) { if (E2E_ENFORCE) throw new Error('e2e-needed'); return text; }
  if (mm.e2e !== 1) setMeta(partner, { e2e: 1 });
  const clean = e2eClean(text); if (!clean) return text;
  const key = await sharedKeyWith(partner, false, E2_SALT);
  const iv = crypto.getRandomValues(new Uint8Array(12)), te = new TextEncoder();
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(CODE + '>' + partner) }, key, te.encode(clean)));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return E2_MARK + e2b64(out);
}
async function e2eOpen(from, wire) {
  let raw; try { raw = e2unb64(String(wire).slice(E2_MARK.length)); } catch (e) { return null; }
  if (raw.length < 29) return null;
  for (const refetch of [false, true]) {
    try {
      const key = await sharedKeyWith(from, refetch, E2_SALT);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: new TextEncoder().encode(from + '>' + CODE) }, key, raw.slice(12));
      if (metaOf(from).e2e !== 1) setMeta(from, { e2e: 1 });
      return new TextDecoder().decode(pt);
    } catch (e) {}
  }
  return null;
}

// Anzeige im Chat-Kopf: 'on' = Ende-zu-Ende aktiv, 'off' = Kontakt kann es (noch) nicht, 'unknown' = noch nicht geprüft
function e2eState(partner) {
  if (!partner) return 'unknown';
  if (metaOf(partner).e2e === 1) return 'on';
  return PARTNER_E2E.has(partner) ? (PARTNER_E2E.get(partner) ? 'on' : 'off') : 'unknown';
}
async function e2eProbe(partner) {
  try {
    if (metaOf(partner).e2e !== 1 && Date.now() - (E2_CAPNO.get(partner) || 0) > 600000) {
      try { await sharedKeyWith(partner, true, E2_SALT); } catch (e) { if (e.message === 'nokey' || e.message === 'unverified') PARTNER_E2E.set(partner, false); }
      if (PARTNER_E2E.get(partner) === true) setMeta(partner, { e2e: 1 }); else if (PARTNER_E2E.has(partner)) E2_CAPNO.set(partner, Date.now());
    }
  } catch (e) {}
  if (partner === PARTNER_CODE && typeof updateP2PUI === 'function') updateP2PUI(typeof isP2PConnected !== 'undefined' && isP2PConnected, '');
}

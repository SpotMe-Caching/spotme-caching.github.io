// ── PROFIL-EINSTELLUNGEN ──────────────────────────────────────────────────
async function showVersion() {
  const el = document.getElementById('chatVer');
  try {
    const keys = await caches.keys();
    const k = keys.filter(x => /^spot-static-chat-v/.test(x)).sort().pop();
    el.textContent = k ? k.replace('spot-static-chat-v', '') : 'unbekannt';
  } catch (e) { el.textContent = 'unbekannt'; }
}
function showDiag() {
  const el = document.getElementById('diagInfo');
  if (!el) return;
  if (!webrtc) { el.textContent = 'Direktverbindung: nicht verfügbar'; return; }
  const ready = webrtc.isPeerReady();
  el.textContent = 'Direktverbindung: ' + (ready ? '✅ bereit' : '⏳ meldet sich an') + (webrtc.lastError ? ' · letzter Fehler: ' + webrtc.lastError : '');
}
function diagText() {
  const l = (webrtc && webrtc.log) ? webrtc.log.slice() : [];
  return ['Chat ' + (document.getElementById('chatVer').textContent), 'Sichtbar: ' + document.visibilityState, 'Online: ' + navigator.onLine, 'Partner: ' + (PARTNER_CODE || '-')].concat(l).join('\n');
}
async function copyDiag() { try { await navigator.clipboard.writeText(diagText()); setMsg('✅ Protokoll kopiert'); } catch (e) { setMsg('Kopieren nicht möglich'); } }
function showSettings() {
  showVersion();
  showDiag();
  setTimeout(() => { const p = document.getElementById('diagLog'); if (p) p.textContent = diagText(); }, 200);
  document.getElementById('setId').value = fmtId(CODE);
  document.getElementById('setName').value = (PROFILE && PROFILE.name) || '';
  document.getElementById('setMsg').textContent = '';
  document.getElementById('comicToggle').checked = comicOn();
  document.getElementById('sndToggle').checked = sndOn();
  document.getElementById('sndVol').value = sndVol();
  { const b = bkInfo(); document.getElementById('bkLast').textContent = b.ts ? `Letzte Sicherung: ${fmtDay(b.ts)}${changesSince() ? ' · seitdem Neues' : ' · alles gesichert'}` : 'Noch keine Sicherung'; }
  hubTab('ich'); hubTiles();
  document.getElementById('settingsLayer').classList.remove('hidden');
  loadHandleInfo();
}
function hubTab(t) {
  document.querySelectorAll('#hubTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('#settingsLayer [data-pane]').forEach(x => x.classList.toggle('hidden', x.dataset.pane !== t));
  const bd = document.querySelector('#settingsLayer .hub-body'); if (bd) bd.scrollTop = 0;
}
function hubTiles() {
  try {
    bgRefresh();
    const rt = document.getElementById('recToggle'); if (rt) rt.checked = lsGet('sm_chat_rec') === '1';
    const st = document.getElementById('seenToggle'); if (st) st.checked = lsGet('sm_chat_lastseen') === '1';
    const rdt = document.getElementById('rdToggle'); if (rdt) rdt.checked = lsGet('sm_chat_rd') === '1';
    const tmt = document.getElementById('timeToggle'); if (tmt) tmt.checked = lsGet('sm_chat_tshow') === '1';
    moodInit();
    const bt = document.getElementById('blowToggle'); if (bt) bt.checked = lsGet('sm_chat_blow') === '1';
    const set = (i, v) => { const e = document.getElementById(i); if (e) e.textContent = v; };
    set('tChats', Object.keys(getContacts()).length);
    set('tVer', HD.count || 0);
    set('tHd', HD.handle ? '@' + HD.handle : '–');
    const b = bkInfo(); set('tBk', b.ts ? (changesSince() ? 'neu!' : '✓') : 'fehlt');
  } catch (e) {}
}
function hideSettings() { document.getElementById('settingsLayer').classList.add('hidden'); }
function setMsg(t) {
  const el = document.getElementById('setMsg'); if (el) { el.textContent = t; setTimeout(() => { if (el.textContent === t) el.textContent = ''; }, 3000); }
  toastMsg(t);
}
// Sichtbare Rückmeldung überall (auch im Chat und weit unten im Hub)
let _toastT = null;
function toastMsg(t) {
  let b = document.getElementById('toastMsg');
  if (!b) {
    b = document.createElement('div'); b.id = 'toastMsg'; b.setAttribute('role', 'status');
    b.style.cssText = 'position:fixed;left:50%;bottom:calc(88px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);max-width:88vw;padding:.7rem 1rem;border-radius:14px;background:#0f2a1e;color:#e8fff3;border:1px solid #2ecc71;font-size:.95rem;line-height:1.3;text-align:center;z-index:99999;box-shadow:0 6px 24px rgba(0,0,0,.5);pointer-events:none;transition:opacity .2s;opacity:0';
    document.body.appendChild(b);
  }
  b.innerHTML = t; b.style.opacity = '1'; clearTimeout(_toastT); _toastT = setTimeout(() => { b.style.opacity = '0'; }, 3500);
}
// Teilen: App-Teilen-Dialog (Capacitor) → Web-Share → Zwischenablage → Link zum Kopieren anzeigen. Immer mit Rückmeldung.
async function shareOut({ title, text, url }) {
  const full = text ? `${text}\n${url}` : url;
  try {
    const cap = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Share;
    if (cap && cap.share) { await cap.share({ title, text: text || undefined, url, dialogTitle: 'Teilen' }); return 'shared'; }
  } catch (e) { if (/cancel/i.test(String((e && (e.message || e.name)) || e))) return 'cancel'; }
  try {
    if (navigator.share) { await navigator.share(text ? { title, text, url } : { title, url }); return 'shared'; }
  } catch (e) { if (e && e.name === 'AbortError') return 'cancel'; }
  try { await navigator.clipboard.writeText(full); toastMsg(text ? '✅ Post-Text + Link kopiert' : '✅ Link kopiert'); return 'copied'; } catch (e) {}
  try {
    const ta = document.createElement('textarea'); ta.value = full; ta.style.cssText = 'position:fixed;opacity:0;top:0'; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove();
    if (ok) { toastMsg(text ? '✅ Post-Text + Link kopiert' : '✅ Link kopiert'); return 'copied'; }
  } catch (e) {}
  try { window.prompt('Link kopieren:', full); } catch (e) { toastMsg(escapeHtml(url)); }
  return 'manual';
}


// ── @HANDLE (Kurzlink /chat/?Name) ─────────────────────────────────────────
let HD = { count: 0, min: 3, handle: null }, HD_OK = false;
// Eigene Hub-Daten (Handle, Freigaben) nachladen, falls der Hub in dieser Sitzung noch nicht offen war
async function ensureHD() {
  if (HD_OK) return;
  try {
    const r = await tfetch(`${API}/messenger/verified/${CODE}?token=${encodeURIComponent(TOKEN)}`, {}, 10000);
    if (r.ok) { HD = await r.json(); HD_OK = true; }
  } catch (e) {}
}
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/; // auch nur Zahlen (wie alte ICQ-Nummern)
const RESERVED_Q = ['add', 'neu', 'info', 'h', 'ref'];
function handleFromSearch(search) {
  try { for (const [k, v] of new URLSearchParams(search)) if (v === '' && HANDLE_RE.test(k) && !RESERVED_Q.includes(k.toLowerCase())) return k; } catch (e) {}
  return '';
}
function handleLink(hd) { return `${location.origin}/chat/?${hd}`; }
async function loadHandleInfo() {
  await syncVerified(true);
  try {
    const r = await tfetch(`${API}/messenger/verified/${CODE}?token=${encodeURIComponent(TOKEN)}`, {}, 10000);
    if (r.ok) { HD = await r.json(); HD_OK = true; if (typeof HD.rec === 'boolean') lsSet('sm_chat_rec', HD.rec ? '1' : '0'); if (typeof HD.seen === 'boolean') lsSet('sm_chat_lastseen', HD.seen ? '1' : '0'); if (typeof HD.rd === 'boolean') lsSet('sm_chat_rd', HD.rd ? '1' : '0'); }
  } catch (e) {}
  renderHandleInfo();
}
function renderPub() {
  const tg = document.getElementById('pubToggle'), box = document.getElementById('pubBox'), tx = document.getElementById('pubText');
  if (!tg) return;
  tg.checked = !!HD.pub; tg.disabled = !HD.handle && !HD.pub;
  box.style.display = HD.pub ? '' : 'none';
  if (HD.pub && tx && document.activeElement !== tx) { tx.value = HD.pubtext || ''; document.getElementById('pubCnt').textContent = tx.value.length + ' / 300'; }
}
async function pubPost(on, text) {
  const r = await tfetch(`${API}/messenger/pubrec`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: CODE, token: TOKEN, on: !!on, text: text || '' }) }, 15000);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'net'); e.code = j.code; throw e; }
  return j;
}
async function setPub(on) {
  try { const j = await pubPost(on, on ? (document.getElementById('pubText').value || HD.pubtext || '') : ''); HD.pub = j.pub; HD.pubtext = j.text || ''; setMsg(on ? '✅ Öffentliches Empfehlen erlaubt' : 'Öffentliches Empfehlen aus'); }
  catch (e) { setMsg(e.code === 'nohandle' ? 'Dafür brauchst du erst einen @Handle' : 'Keine Verbindung – bitte später erneut versuchen'); }
  renderPub();
}
async function savePubText() {
  try { const j = await pubPost(true, document.getElementById('pubText').value); HD.pubtext = j.text || ''; setMsg('✅ Text gespeichert'); }
  catch (e) { setMsg('Nicht gespeichert – bitte später erneut versuchen'); }
}
function renderHandleInfo() {
  hubTiles(); renderPub();
  const info = document.getElementById('hdInfo'), row = document.getElementById('hdRow');
  const share = document.getElementById('hdShare'), free = document.getElementById('hdFree'), inp = document.getElementById('hdInput');
  if (!info) return;
  if (HD.handle) {
    info.innerHTML = `Dein Kurzlink: <b id="hdLinkTxt" style="text-decoration:underline;cursor:pointer" onclick="copyHandleLink()">${escapeHtml(handleLink(HD.handle).replace(/^https?:\/\//, ''))}</b> <small>(antippen = kopieren)</small>`;
    row.style.display = ''; share.style.display = ''; free.style.display = '';
    inp.value = '@' + HD.handle;
  } else if ((HD.count || 0) >= (HD.min || 3)) {
    info.textContent = `Du hast ${HD.count} Sternfreunde ✦ – such dir einen @Handle aus. Er ersetzt deine ID nicht, du hast dann einen kurzen Link.`;
    row.style.display = ''; share.style.display = 'none'; free.style.display = 'none';
  } else {
    info.textContent = `Ab ${HD.min || 3} Sternfreunden (goldenes ✦) kannst du dir einen @Handle aussuchen. Aktuell: ${HD.count || 0} – zählt, sobald beide Seiten online waren und das ✦ haben.`;
    row.style.display = 'none'; share.style.display = 'none'; free.style.display = 'none';
  }
}
// iOS/Safari: Autokorrektur kann Leerzeichen, unsichtbare Zeichen oder ein Voll­breit-＠ einschleusen → vorher bereinigen
function cleanHandleInput(t) { return String(t || '').normalize('NFKC').replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '').replace(/^@/, ''); }
async function claimHandle() {
  const v = cleanHandleInput(document.getElementById('hdInput').value);
  if (!HANDLE_RE.test(v)) return setMsg('3–20 Zeichen: Buchstaben, Zahlen, _ (auch nur Zahlen, wie früher bei ICQ)');
  try {
    const r = await tfetch(`${API}/messenger/handle`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: CODE, token: TOKEN, handle: v })
    }, 15000);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return setMsg(j.error || 'Konnte nicht gespeichert werden');
    HD.handle = j.handle; renderHandleInfo(); setMsg('✅ @' + j.handle + ' gehört dir');
  } catch (e) { setMsg('Keine Verbindung zum Server'); }
}
async function releaseHandle() {
  if (!confirm('@' + HD.handle + ' freigeben? Dein Kurzlink funktioniert dann nicht mehr, deine ID bleibt.')) return;
  try {
    const r = await tfetch(`${API}/messenger/handle`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: CODE, token: TOKEN })
    }, 15000);
    if (!r.ok) throw new Error('x');
    HD.handle = null; document.getElementById('hdInput').value = ''; renderHandleInfo(); setMsg('Handle freigegeben');
  } catch (e) { setMsg('Konnte nicht freigegeben werden'); }
}
async function copyHandleLink() {
  if (!HD.handle) return;
  const u = handleLink(HD.handle);
  try { await navigator.clipboard.writeText(u); toastMsg('✅ Kurzlink kopiert'); } catch (e) { try { window.prompt('Link kopieren:', u); } catch (e2) {} }
}
async function shareHandle() {
  if (!HD.handle) return;
  // Teilen über den Server-Link (/s/<Handle>): liefert die Vorschau mit Bild + @Handle und leitet Menschen sofort weiter
  const url = `${API.replace(/\/api\/?$/, '')}/s/${HD.handle}`;
  await shareOut({ title: 'Spot-Chat', text: `Schreib mir im Spot-Chat: @${HD.handle}`, url });
}

async function copyId() {
  const el = document.getElementById('setId');
  try { await navigator.clipboard.writeText(el.value); } catch (e) { el.select(); try { document.execCommand('copy'); } catch (e2) {} }
  setMsg('✅ Kopiert');
}
async function shareId() {
  const url = `${location.origin}/chat/?add=${CODE}`;
  const text = `Schreib mir im Spot-Chat – meine ID: ${fmtId(CODE)}`;
  try {
    if (navigator.share) { await navigator.share({ title: 'Spot-Chat', text, url }); return; }
    await navigator.clipboard.writeText(`${text}\n${url}`);
    setMsg('✅ Link kopiert');
  } catch (e) {}
}

async function saveName() {
  const name = document.getElementById('setName').value.trim();
  if (!name) return setMsg('Bitte einen Namen eingeben');
  try {
    const res = await tfetch(`${API}/messenger/rename`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: CODE, token: TOKEN, name })
    });
    if (!res.ok) throw new Error();
    PROFILE = { code: CODE, name };
    lsSet('sm_chat_profile', JSON.stringify(PROFILE));
    setMsg('✅ Name gespeichert');
  } catch (e) { setMsg('Keine Verbindung – bitte später erneut versuchen'); }
}

// ── Sicherung ───────────────────────────────────────────────────────────────
const BK_KEY = 'sm_chat_bk', CHG_KEY = 'sm_chat_chg', SNOOZE_KEY = 'sm_chat_bk_snooze';
function bkInfo() { try { return JSON.parse(lsGet(BK_KEY) || '{}') || {}; } catch (e) { return {}; } }
function chgNow() { return parseInt(lsGet(CHG_KEY) || '0', 10) || 0; }
function noteChange() { lsSet(CHG_KEY, String(chgNow() + 1)); }
function changesSince() { return Math.max(0, chgNow() - (bkInfo().chg || 0)); }
function fmtDay(ts) { const d = new Date(ts); return `${d.getDate()}.${d.getMonth() + 1}.`; }
// Erinnerung: es gibt Neues seit der letzten Sicherung (nie gesichert → gleich; sonst höchstens einmal am Tag)
function backupDue() {
  if (!CODE || changesSince() <= 0) return false;
  if (Date.now() < (parseInt(lsGet(SNOOZE_KEY) || '0', 10) || 0)) return false;
  const b = bkInfo();
  return !b.ts || Date.now() - b.ts >= 86400000 || changesSince() >= 40;
}
function updateBackupBar() {
  const el = document.getElementById('backupBar');
  if (!el) return;
  if (!backupDue()) { el.className = 'backup-bar hidden'; el.innerHTML = ''; return; }
  const b = bkInfo();
  el.className = 'backup-bar';
  el.innerHTML = `<span>💾 ${b.ts ? 'Neue Chats seit deiner Sicherung vom ' + fmtDay(b.ts) + '.' : 'Noch keine Sicherung – schütze deine Chats vor Verlust.'}</span>
    <span class="bk-btns"><button class="note-btn" onclick="openBackupDialog()">Jetzt sichern</button><button class="note-btn ghost" onclick="snoozeBackup()">Später</button></span>`;
}
function snoozeBackup() { lsSet(SNOOZE_KEY, String(Date.now() + 86400000)); updateBackupBar(); }
let BK_FROM_SETTINGS = false;
function openBackupDialog() {
  BK_FROM_SETTINGS = !document.getElementById('settingsLayer').classList.contains('hidden');
  document.getElementById('bkPass').value = '';
  document.getElementById('bkMsg').textContent = '';
  document.getElementById('settingsLayer').classList.add('hidden');
  document.getElementById('backupLayer').classList.remove('hidden');
}
function closeBackupDialog() { document.getElementById('backupLayer').classList.add('hidden'); }
function bkB64(buf) { let s = ''; new Uint8Array(buf).forEach(b => s += String.fromCharCode(b)); return btoa(s); }
function bkUnB64(str) { const s = atob(str); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
async function bkKey(pass, salt, it) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: it, hash: 'SHA-256' }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function bkEncrypt(text, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12)), it = 200000;
  const key = await bkKey(pass, salt, it);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
  return { app: 'spot-chat', v: 2, enc: { kdf: 'PBKDF2-SHA256', it, salt: bkB64(salt), iv: bkB64(iv), data: bkB64(data) } };
}
async function bkDecrypt(obj, pass) {
  const e = obj.enc, key = await bkKey(pass, bkUnB64(e.salt), e.it);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bkUnB64(e.iv) }, key, bkUnB64(e.data));
  return JSON.parse(new TextDecoder().decode(plain));
}
function bkDownload(file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function bkSlug(t) { return String(t || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24); }
async function doBackup() {
  const btn = document.getElementById('bkGo'), msg = document.getElementById('bkMsg');
  const pass = document.getElementById('bkPass').value;
  const prevBk = lsGet(BK_KEY), prevSnooze = lsGet(SNOOZE_KEY);
  btn.disabled = true; msg.textContent = '';
  try {
    // Sicherungsstand zuerst setzen, damit er auch in der Datei steht
    lsSet(BK_KEY, JSON.stringify({ ts: Date.now(), chg: chgNow() }));
    lsSet(SNOOZE_KEY, '0');
    const data = { app: 'spot-chat', v: 1, items: {} };
    Object.keys(localStorage).filter(k => k.startsWith('sm_chat_')).forEach(k => { data.items[k] = localStorage.getItem(k); });
    const out = pass ? await bkEncrypt(JSON.stringify(data), pass) : data;
    // Dateiname mit @Handle (sonst Anzeigename, sonst ID) – hilft später bei mehreren Profilen pro Nutzer
    try { await Promise.race([ensureHD(), new Promise(r => setTimeout(r, 2000))]); } catch (e) {}
    const who = bkSlug((HD && HD.handle) || (PROFILE && PROFILE.name) || CODE) || bkSlug(CODE) || 'profil';
    const file = new File([JSON.stringify(out)], `${who}_WeSeeQ-Sicherung_${new Date().toISOString().slice(0, 10)}.json`, { type: 'application/json' });
    let done = false, where = '';
    const CAP = window.Capacitor, capP = CAP && CAP.Plugins;
    const isApp = !!(CAP && CAP.isNativePlatform && CAP.isNativePlatform());
    if (isApp && capP && capP.Filesystem) {
      // APK (WebView): <a download> mit blob: tut dort nichts → Datei über das Filesystem-Plugin speichern
      const fs = capP.Filesystem, text = JSON.stringify(out);
      try {
        try { if (fs.requestPermissions) await fs.requestPermissions(); } catch (e) {}
        await fs.writeFile({ path: 'WeSeeQ/' + file.name, data: text, directory: 'DOCUMENTS', encoding: 'utf8', recursive: true });
        done = true; where = 'Dokumente/WeSeeQ/' + file.name;
      } catch (e1) {
        // Fallback: App-Cache + Teilen-Dialog (dort „In Dateien speichern“ / Drive / senden)
        try {
          const w = await fs.writeFile({ path: file.name, data: text, directory: 'CACHE', encoding: 'utf8' });
          if (!capP.Share || !capP.Share.share) throw new Error('no-share');
          await capP.Share.share({ title: 'WeSeeQ – Sicherung', url: w.uri, dialogTitle: 'Sicherung speichern' });
          done = true; where = 'über den Teilen-Dialog';
        } catch (e2) { done = false; if (!(e2 && /cancel/i.test(String(e2.message || e2)))) msg.textContent = 'Speichern nicht möglich – bitte Speicher-Berechtigung prüfen.'; }
      }
    } else if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'WeSeeQ – Sicherung' }); done = true; }
      catch (e) { if (e && e.name === 'AbortError') done = false; else { bkDownload(file); done = true; } }
    } else { bkDownload(file); done = true; }
    if (!done) {
      if (prevBk === null) localStorage.removeItem(BK_KEY); else lsSet(BK_KEY, prevBk);
      if (prevSnooze === null) localStorage.removeItem(SNOOZE_KEY); else lsSet(SNOOZE_KEY, prevSnooze);
      if (!msg.textContent) msg.textContent = 'Abgebrochen – nichts gesichert.';
    } else {
      closeBackupDialog(); updateBackupBar();
      if (BK_FROM_SETTINGS) setTimeout(() => { try { showSettings(); setMsg((pass ? '✅ Gesichert (mit Passwort)' : '✅ Gesichert – sicher aufbewahren, die Datei enthält deinen Zugang') + (where ? ' · ' + where : '')); } catch (e) {} }, 0);
    }
  } catch (e) {
    console.error('[Backup]', e);
    if (prevBk === null) localStorage.removeItem(BK_KEY); else lsSet(BK_KEY, prevBk);
    msg.textContent = 'Sicherung fehlgeschlagen.';
  }
  btn.disabled = false;
}
async function importBackup(input, fromSetup) {
  const say = fromSetup ? (t => { document.getElementById('registerError').textContent = t; }) : setMsg;
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  try {
    let data = JSON.parse(await f.text());
    if (data && data.enc) {
      const pass = prompt('Diese Sicherung ist mit einem Passwort geschützt. Passwort:');
      if (pass === null) return;
      try { data = await bkDecrypt(data, pass); } catch (e) { say('Passwort falsch oder Datei beschädigt'); return; }
    }
    const items = data && data.app === 'spot-chat' && data.items;
    if (!items || !items.sm_chat_code || !items.sm_chat_token) throw new Error();
    if (!fromSetup && !confirm('Aktuelles Profil und alle Chats auf diesem Gerät durch die Sicherung ersetzen? Dieses Gerät übernimmt danach die ID, andere Geräte mit derselben ID werden ersetzt.')) return;
    stopRuntime(); wipeLocal();
    Object.keys(items).forEach(k => { if (k.startsWith('sm_chat_')) lsSet(k, String(items[k])); });
    lsSet('sm_dev_claim', '1'); // dieses Gerät übernimmt die ID, andere Geräte gelten dann als ersetzt
    location.reload();
  } catch (e) { say('Datei nicht lesbar – bitte die Sicherungsdatei (.json) wählen'); }
}

async function deleteEverything() {
  if (!confirm('Wirklich ALLES löschen? Profil, ID, Chats auf diesem Gerät und alle Daten auf dem Server. Das geht nicht rückgängig.')) return;
  try {
    const res = await tfetch(`${API}/account/${CODE}`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    if (!res.ok && res.status !== 403) throw new Error();
  } catch (e) { return setMsg('Keine Verbindung – Server-Daten konnten nicht gelöscht werden. Bitte später erneut.'); }
  stopRuntime(); imgDeleteAll(); wipeLocal();
  hideSettings();
  try { const regs = await navigator.serviceWorker.getRegistrations(); await Promise.all(regs.map(r => r.unregister())); } catch (e) {}
  location.reload();
}


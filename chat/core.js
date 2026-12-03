// ── GLOBAL VARIABLES ───────────────────────────────────────────────────────
const API = 'https://spotme-chat-obom.onrender.com/api';

let CODE = null, TOKEN = null, PROFILE = null;
let CURRENT_ROOM = null, PARTNER_CODE = null, PARTNER_NAME = null;
let RENDERED_MSG_COUNT = 0; // FIX: für inkrementelles Rendern in renderMessages()
let POLL_TIMER = null;
const CHAT_PREFIX = 'sm_chat_msg_'; // eigener Speicher – getrennt vom Caching-Chat (sm_local_msg_)

// ══════════════════════════════════════════════════════════════════════════
// LOKALE VERSCHLÜSSELUNG (AES-GCM, Web Crypto API)
// Philosophie: Server ist nur 7-Tage-Zwischenspeicher, P2P ist per WebRTC
// (DTLS) verschlüsselt – aber localStorage lag bisher im Klartext auf dem
// Gerät. Das ist das lokale "Backup" (bleibt bis App/Speicher gelöscht wird),
// also muss es genauso codiert sein wie der Rest der Kette.
// Schlüssel wird aus CODE+TOKEN abgeleitet (PBKDF2) – nie gespeichert,
// nur pro Session im Speicher gehalten.
// ══════════════════════════════════════════════════════════════════════════
let _localCryptoKey = null;

async function getLocalCryptoKey() {
  if (_localCryptoKey) return _localCryptoKey;
  if (!CODE || !TOKEN) {
    throw new Error('Kein CODE/TOKEN vorhanden – Verschlüsselung nicht möglich');
  }
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(CODE + ':' + TOKEN),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  _localCryptoKey = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: enc.encode('spotme-chat-local-v1'),
      iterations: 100000,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return _localCryptoKey;
}

// Beim Logout: Schlüssel aus dem Speicher werfen
function clearLocalCryptoKey() {
  _localCryptoKey = null;
}

async function encryptLocalData(obj) {
  const key = await getLocalCryptoKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new TextEncoder();
  const data = enc.encode(JSON.stringify(obj));
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  const combined = new Uint8Array(iv.length + cipherBuf.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipherBuf), iv.length);
  let binary = '';
  combined.forEach(b => binary += String.fromCharCode(b));
  return 'enc1:' + btoa(binary); // Prefix markiert Format-Version
}

async function decryptLocalData(stored) {
  if (typeof stored !== 'string' || !stored.startsWith('enc1:')) {
    // Altes Klartext-Format (vor Verschlüsselungs-Update) → Migration
    return JSON.parse(stored);
  }
  const key = await getLocalCryptoKey();
  const binary = atob(stored.slice(5));
  const combined = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) combined[i] = binary.charCodeAt(i);
  const iv = combined.slice(0, 12);
  const data = combined.slice(12);
  const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

// Wrapper: Nachrichten eines Rooms laden/speichern (ersetzt direkte
// localStorage.getItem/setItem-Aufrufe für Chat-Nachrichten)
async function loadRoomMessages(room) {
  const raw = localStorage.getItem(CHAT_PREFIX + room);
  if (!raw) return [];
  try {
    const msgs = await decryptLocalData(raw);
    return Array.isArray(msgs) ? msgs : [];
  } catch (e) {
    console.error('[Crypto] Entschlüsselung fehlgeschlagen für', room, e);
    return [];
  }
}

async function saveRoomMessages(room, msgs) {
  try {
    const enc = await encryptLocalData(msgs);
    localStorage.setItem(CHAT_PREFIX + room, enc);
    noteChange();
    try { coreMerge(room, msgs); } catch (e) {}
  } catch (e) {
    console.error('[Crypto] Verschlüsselung fehlgeschlagen für', room, e);
  }
}

// ── BEZIEHUNGS-KERN (Basis für Universum, Sternbild, Sternstufen) ──────────────
// Pro Kontakt nur Zahlen, nie Text: m = von mir gesendet, t = von ihm empfangen, f = erster Austausch, l = letzter Austausch, a = Tage mit Austausch (ld = letzter gezählter Tag).
// Zähler wachsen nur (max/min-Merge): Chats löschen oder History neu laden verändert das Universum nicht.
// Liegt in sm_chat_core und ist damit automatisch in der Sicherung.
const CORE_KEY = 'sm_chat_core';
function coreGet() { try { const o = JSON.parse(localStorage.getItem(CORE_KEY) || '{}'); return (o && o.c) ? o.c : {}; } catch (e) { return {}; } }
function coreMerge(room, msgs) {
  if (!CODE || !room || !Array.isArray(msgs)) return;
  const partner = String(room).split('-').filter(x => x !== CODE)[0];
  if (!partner) return;
  let m = 0, t = 0, f = 0, l = 0;
  const days = new Set();
  msgs.forEach(x => {
    if (!x || x.kind === 'egghint') return;
    if (x.from === CODE) m++; else t++;
    if (x.ts && (!f || x.ts < f)) f = x.ts;
    if (x.ts && x.ts > l) l = x.ts;
    if (x.ts) days.add(Math.floor(x.ts / 864e5));
  });
  if (!m && !t) return;
  const all = coreGet(), o = all[partner] || { m: 0, t: 0, f: 0, l: 0, a: 0, ld: 0 };
  // a = Tage mit Austausch (wächst nur): Tage neuer als ld zählen dazu; sonst ggf. aus vollem Verlauf
  const maxDay = days.size ? Math.max(...days) : 0;
  let newDays = 0; days.forEach(d => { if (d > (o.ld || 0)) newDays++; });
  const n = { m: Math.max(o.m || 0, m), t: Math.max(o.t || 0, t), f: (o.f && f) ? Math.min(o.f, f) : (o.f || f), l: Math.max(o.l || 0, l),
    a: Math.max(days.size, (o.a || 0) + newDays), ld: Math.max(o.ld || 0, maxDay) };
  if (n.m === o.m && n.t === o.t && n.f === o.f && n.l === o.l && n.a === (o.a || 0) && n.ld === (o.ld || 0)) return;
  all[partner] = n;
  try { localStorage.setItem(CORE_KEY, JSON.stringify({ v: 1, c: all })); } catch (e) {}
}
// Einmal beim Start: bestehende Chats in den Kern übernehmen (auch für Nutzer, die vor dieser Version angefangen haben)
async function coreBackfill() {
  if (!CODE) return;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || k.indexOf(CHAT_PREFIX) !== 0) continue;
      const room = k.slice(CHAT_PREFIX.length);
      if (room.split('-').indexOf(CODE) < 0) continue;
      coreMerge(room, await loadRoomMessages(room));
    }
  } catch (e) {}
}

// WebRTC / P2P Status
let webrtc = null;
let isP2PConnected = false;
let p2pConnectionTime = null;


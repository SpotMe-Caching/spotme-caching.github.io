// ══════════════════════════════════════════════════════════════════════════════
// SPOTME SERVER v12.01– PostgreSQL (inkl. SpotCache & Messenger Invites)
//
// Features:
//   • 24h Offline-Sichtbarkeit  → visible_until Timestamp pro Profil
//   • Offline-Nachrichten       → Nachricht hinterlassen wenn Nutzer offline
//   • Dialog-Erkennung          → Sobald Antwort erfolgt, kein Stundenlimit mehr
//   • Ping-Endpunkt             → Für Heartbeat (Render Free Tier)
//   • Spot-Nachrichten          → type, source, spot_type Felder
//   • Dates-Spot                → looking_for Feld
//   • Avatar-Upload             → Profilbilder als Base64 in DB
//   • Avatar-Moderation         → Admin freigeben/ablehnen
//   • Profile Comments          → Story-Kommentare (öffentlich)
//   • SpotCache                 → Geheime Treffpunkte (wishTags/offerTags)
//   • Messenger Invites         → RAM-basierte Einladungen
//
// Setup:
//   npm install pg
//   Render: DATABASE_URL wird automatisch gesetzt wenn du eine Postgres-DB
//           verlinkst. Lokal: DATABASE_URL=postgres://user:pass@localhost/spotme
// ══════════════════════════════════════════════════════════════════════════════

"use strict";

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const webpush = require("web-push");
const { ExpressPeerServer } = require("peer");
const { Pool } = require("pg");

// ══════════════════════════════════════════════════════════════════════════════
// VERSCHLÜSSELUNG (AES-256-CBC via Node.js crypto)
// CRYPTO_KEY = 64-stelliger Hex-String in Render Environment Variables setzen
// openssl rand -hex 32  →  erzeugt einen sicheren Key
// ══════════════════════════════════════════════════════════════════════════════
const CRYPTO_KEY = process.env.CRYPTO_KEY || null;
const CRYPTO_ALGO = "aes-256-cbc";

function encrypt(text) {
  if (text == null || !CRYPTO_KEY) return text;
  try {
    const iv = crypto.randomBytes(16);
    const key = Buffer.from(CRYPTO_KEY, "hex");
    const cipher = crypto.createCipheriv(CRYPTO_ALGO, key, iv);
    const enc = Buffer.concat([cipher.update(String(text)), cipher.final()]);
    return iv.toString("hex") + ":" + enc.toString("hex");
  } catch (e) {
    console.error("encrypt error:", e.message);
    return text;
  }
}

function decrypt(text) {
  if (text == null || !CRYPTO_KEY || !String(text).includes(":")) return text;
  try {
    const [ivHex, encHex] = String(text).split(":");
    const key = Buffer.from(CRYPTO_KEY, "hex");
    const decipher = crypto.createDecipheriv(
      CRYPTO_ALGO,
      key,
      Buffer.from(ivHex, "hex"),
    );
    return Buffer.concat([
      decipher.update(Buffer.from(encHex, "hex")),
      decipher.final(),
    ]).toString();
  } catch (e) {
    return text;
  }
}

function decryptProfile(p) {
  if (!p) return p;
  const dec = {
    ...p,
    name: decrypt(p.name),
    bio: decrypt(p.bio),
    orientation: decrypt(p.orientation),
    role: decrypt(p.role),
    lookingFor: decrypt(p.lookingFor),
    helpMode: decrypt(p.helpMode),
    helpCategory: decrypt(p.helpCategory),
    category: decrypt(p.category),
  };
  // SpotCache: JSON-Arrays entschlüsseln
  if (p.wish_tags) {
    try {
      dec.wishTags = JSON.parse(decrypt(p.wish_tags) || "[]");
    } catch {
      dec.wishTags = [];
    }
  } else {
    dec.wishTags = null;
  }
  if (p.offer_tags) {
    try {
      dec.offerTags = JSON.parse(decrypt(p.offer_tags) || "[]");
    } catch {
      dec.offerTags = [];
    }
  } else {
    dec.offerTags = null;
  }
  return dec;
}

const app = express();

app.use((req, res, next) => {
  console.log(
    `[${new Date().toISOString()}] ${req.method} ${req.path} from ${req.ip}`,
  );
  next();
});

// Langsame Aufrufe im Log sichtbar machen (z. B. wenn die externe Datenbank hakt)
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on("finish", () => {
    const ms = Date.now() - t0;
    if (ms > 1500) console.warn(`🐢 langsam: ${req.method} ${req.path} → ${res.statusCode} in ${ms} ms`);
  });
  next();
});

app.use(cors());
app.use(express.json({ limit: "10mb" }));

// ---------- PeerJS ----------
const server = require("http").createServer(app);
const peerServer = ExpressPeerServer(server, {
  path: "/",
  allow_discovery: true,
  proxied: true,
});
app.use("/peerjs", peerServer);

// ── PEERJS IDENTITÄTS-SCHUTZ ────────────────────────────────────────────────
// PeerJS vergibt IDs (= unser 6-stelliger Code) ohne jede Prüfung gegen den
// Server. Ist ein Nutzer offline, könnte sich sonst jeder mit dessen Code
// registrieren und alle künftigen P2P-Verbindungsversuche kapern.
// Fix: Client muss sich VOR der Peer-Registrierung ein kurzlebiges Ticket
// holen (nur mit gültigem Token möglich). Bei der tatsächlichen PeerJS-
// Verbindung wird geprüft, ob für diese ID gerade ein frisches Ticket
// ausgestellt wurde – falls nicht, wird die Verbindung sofort gekappt.
const peerTickets = new Map(); // code -> expiresAt (Timestamp)
const peerClients = new Map(); // code -> aktuelles PeerJS-Client-Objekt (um alte, tote Sockets zu ersetzen)
const PEER_TICKET_TTL_MS = 30_000;

app.post("/api/peer-ticket", async (req, res) => {
  const { code, token } = req.body;
  if (!code || !token) {
    return res.status(400).json({ error: "code und token erforderlich" });
  }
  try {
    const { rows } = await pool.query(
      `SELECT token FROM profiles WHERE code = $1 AND spot IN ('caching','messenger') LIMIT 1`,
      [code],
    );
    if (!rows.length || rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Code oder Token" });
    }
    peerTickets.set(code, Date.now() + PEER_TICKET_TTL_MS);
    // Wer ein gültiges Ticket holt, ist der Besitzer der ID. Ein alter Eintrag, dessen Verbindung
    // schon weg ist (z. B. WLAN/VPN-Wechsel), blockiert sonst die neue Anmeldung bis zu 90 s
    // ("unavailable-id"). Darum den alten Socket sofort beenden.
    const old = peerClients.get(code);
    if (old) {
      peerClients.delete(code);
      try {
        const sock = old.getSocket && old.getSocket();
        if (sock) (sock.terminate ? sock.terminate() : sock.close());
      } catch (e) {}
    }
    res.json({ ok: true, ttl: PEER_TICKET_TTL_MS });
  } catch (e) {
    console.error("POST /api/peer-ticket:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Aufräumen abgelaufener Tickets (verhindert unbegrenztes Map-Wachstum)
setInterval(() => {
  const now = Date.now();
  for (const [code, expiresAt] of peerTickets) {
    if (expiresAt < now) peerTickets.delete(code);
  }
}, 60_000);

peerServer.on("connection", (client) => {
  const id = client.getId();
  const expiresAt = peerTickets.get(id);

  if (!expiresAt || expiresAt < Date.now()) {
    console.warn(
      `🚫 PeerJS: Verbindung ohne gültiges Ticket für ID "${id}" – gekappt`,
    );
    try {
      // Realm-basiertes Entfernen (versionsunabhängigster Weg im peer-Paket)
      const realm = peerServer.get("realm");
      if (realm && typeof realm.removeClientById === "function") {
        realm.removeClientById(id);
      }
      // Fallback: Socket direkt schließen
      const socket = client.getSocket?.();
      if (socket && typeof socket.close === "function") socket.close();
    } catch (e) {
      console.error("PeerJS Kick fehlgeschlagen:", e.message);
    }
    return;
  }

  // Ticket ist einmalig gültig
  peerTickets.delete(id);
  peerClients.set(id, client);
  console.log(`✅ PeerJS: ID "${id}" mit gültigem Ticket verbunden`);
});

// ---------- PostgreSQL Pool ----------
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("render.com")
    ? { rejectUnauthorized: false }
    : false,
  keepAlive: true,               // Verbindungen zur externen DB offen halten
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000, // nicht ewig auf eine tote Verbindung warten
});
pool.on("error", (e) => console.error("pg pool:", e.message));

// ---------- Web Push / VAPID ----------
// Beim ersten Start ohne Env-Vars: Schlüssel einmalig generieren + loggen.
// → In Render unter Environment als VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY eintragen.
// → Danach neu deployen – ab dann sind die Schlüssel stabil.
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
  const keys = webpush.generateVAPIDKeys();
  console.log(
    "🔑 VAPID Schlüssel (einmalig generiert – bitte in Render speichern!):",
  );
  console.log("   VAPID_PUBLIC_KEY =", keys.publicKey);
  console.log("   VAPID_PRIVATE_KEY=", keys.privateKey);
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
}
webpush.setVapidDetails(
  "mailto:admin@spotme.app",
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY,
);

// ---------- Konstanten ----------
const OFFLINE_VISIBLE_MS = 24 * 60 * 60 * 1000;
const OFFLINE_MSG_MAX = 280;
const OFFLINE_MSG_RATE_MS = 60 * 60 * 1000;

// ══════════════════════════════════════════════════════════════════════════════
// DATENBANK – Tabellen anlegen (beim Start)
// ══════════════════════════════════════════════════════════════════════════════
async function initDB() {
  // Profiles
  await pool.query(`
    CREATE TABLE IF NOT EXISTS profiles (
      code          TEXT NOT NULL,
      spot          TEXT NOT NULL DEFAULT 'gay',
      name          TEXT NOT NULL,
      age           INTEGER,
      region        TEXT NOT NULL,
      province      TEXT,
      city          TEXT,
      orientation   TEXT,
      role          TEXT,
      trans         BOOLEAN DEFAULT FALSE,
      crossdresser  BOOLEAN DEFAULT FALSE,
      looking_for   TEXT,
      help_mode     TEXT,
      help_category TEXT,
      category      TEXT,
      bio           TEXT,
      token         TEXT NOT NULL,
      last_seen     BIGINT,
      updated_at    BIGINT NOT NULL,
      visible_until BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (code, spot)
    );
  `);

  // Verifikationen
  await pool.query(`
    CREATE TABLE IF NOT EXISTS verifications (
      id          SERIAL PRIMARY KEY,
      to_code     TEXT NOT NULL,
      to_spot     TEXT NOT NULL DEFAULT 'gay',
      from_code   TEXT NOT NULL,
      type        TEXT NOT NULL CHECK (type IN ('personal','chat')),
      created_at  BIGINT NOT NULL,
      UNIQUE(to_code, to_spot, from_code, type)
    );
  `);

  // Verpasste Anrufe
  await pool.query(`
    CREATE TABLE IF NOT EXISTS missed_calls (
      id          SERIAL PRIMARY KEY,
      recipient   TEXT NOT NULL,
      caller_id   TEXT NOT NULL,
      caller_name TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_missed_recipient ON missed_calls(recipient);
    CREATE INDEX IF NOT EXISTS idx_missed_created   ON missed_calls(created_at);
  `);

  // Offline-Nachrichten
  await pool.query(`
    CREATE TABLE IF NOT EXISTS offline_messages (
      id          SERIAL PRIMARY KEY,
      recipient   TEXT NOT NULL,
      sender_code TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      message     TEXT NOT NULL,
      type        TEXT,
      source      TEXT,
      spot_type   TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      read        BOOLEAN NOT NULL DEFAULT FALSE
    );
    CREATE INDEX IF NOT EXISTS idx_offmsg_recipient ON offline_messages(recipient);
    CREATE INDEX IF NOT EXISTS idx_offmsg_created   ON offline_messages(created_at);
  `);

  // Profile Comments
  await pool.query(`
    CREATE TABLE IF NOT EXISTS profile_comments (
      id            SERIAL PRIMARY KEY,
      profile_code  TEXT NOT NULL,
      profile_spot  TEXT NOT NULL DEFAULT 'dates',
      sender_code   TEXT NOT NULL,
      sender_name   TEXT NOT NULL,
      message       TEXT NOT NULL CHECK (char_length(message) <= 140),
      created_at    BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pc_profile ON profile_comments(profile_code, profile_spot);
    CREATE INDEX IF NOT EXISTS idx_pc_created ON profile_comments(created_at);
  `);

  // SpotCache v1 (Requests)
  await pool.query(`
  CREATE TABLE IF NOT EXISTS spot_cache_requests (
    id            SERIAL PRIMARY KEY,
    from_code     TEXT NOT NULL,
    to_code       TEXT NOT NULL,
    wish          TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending',
    location_lat  DOUBLE PRECISION,
    location_lng  DOUBLE PRECISION,
    unlocked_at   BIGINT,
    created_at    BIGINT NOT NULL,
    UNIQUE(from_code, to_code, wish)
  );
`);

  // SpotCache v2 – User-eigene Geocaching-Spots
  await pool.query(`
  CREATE TABLE IF NOT EXISTS user_spots (
    id           SERIAL PRIMARY KEY,
    code         TEXT NOT NULL,
    lat          DOUBLE PRECISION NOT NULL,
    lng          DOUBLE PRECISION NOT NULL,
    name         TEXT NOT NULL,
    description  TEXT,
    wish_tag     TEXT NOT NULL,
    image        TEXT,
    image_status TEXT DEFAULT 'pending',
    created_at   BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_user_spots_code ON user_spots(code);
  CREATE INDEX IF NOT EXISTS idx_user_spots_wish ON user_spots(wish_tag);
`);

  // Donate (SumUp) Datenbank
  await pool.query(`
  CREATE TABLE IF NOT EXISTS donations (
    id          SERIAL PRIMARY KEY,
    reference   TEXT UNIQUE NOT NULL,
    amount      DECIMAL(10,2) NOT NULL,
    status      TEXT NOT NULL,
    created_at  TIMESTAMPTZ DEFAULT NOW()
  );
`);

  // SpotCache v2 – Einladungen mit Zeitfenster
  await pool.query(`
  CREATE TABLE IF NOT EXISTS spot_cache_invites (
    id          SERIAL PRIMARY KEY,
    from_code   TEXT NOT NULL,
    to_code     TEXT NOT NULL,
    spot_id     INTEGER NOT NULL REFERENCES user_spots(id),
    time_start  BIGINT NOT NULL,
    time_end    BIGINT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',
    checked_in_from BOOLEAN DEFAULT FALSE,
    checked_in_to   BOOLEAN DEFAULT FALSE,
    created_at  BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_invites_from ON spot_cache_invites(from_code);
  CREATE INDEX IF NOT EXISTS idx_invites_to ON spot_cache_invites(to_code);
  CREATE INDEX IF NOT EXISTS idx_invites_status ON spot_cache_invites(status);
`);

  // Spalten nachträglich hinzufügen
  try {
    await pool.query(
      `ALTER TABLE offline_messages ADD COLUMN IF NOT EXISTS type TEXT`,
    );
    await pool.query(
      `ALTER TABLE offline_messages ADD COLUMN IF NOT EXISTS client_id TEXT`,
    );
    await pool.query(
      `CREATE INDEX IF NOT EXISTS idx_offmsg_client ON offline_messages(sender_code, recipient, client_id)`,
    );
    await pool.query(
      `ALTER TABLE offline_messages ADD COLUMN IF NOT EXISTS source TEXT`,
    );
    await pool.query(
      `ALTER TABLE offline_messages ADD COLUMN IF NOT EXISTS spot_type TEXT`,
    );
    // Gast-Profile (schneller Einstieg): guest=true bis ein vollständiges Profil gespeichert wird
    await pool.query(`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS guest BOOLEAN DEFAULT FALSE`);
    // Messenger: stillgelegte Kontakte (owner hat other beendet) + Erstkontakt-Zähler pro Paar.
    // Nur Code-Paare, keine Inhalte.
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_closed (
      owner TEXT NOT NULL, other TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (owner, other))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_pairs (
      lo TEXT NOT NULL, hi TEXT NOT NULL, initiator TEXT NOT NULL,
      answered BOOLEAN NOT NULL DEFAULT FALSE, init_cnt INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL, PRIMARY KEY (lo, hi))`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_msgr_pairs_init ON messenger_pairs(initiator, created_at)`);
    // Messenger: gegenseitig besiegelte Paare (goldenes ✦). Erst "beide bestätigt" zählt.
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_verified (
      lo TEXT NOT NULL, hi TEXT NOT NULL, lo_ok BOOLEAN NOT NULL DEFAULT FALSE, hi_ok BOOLEAN NOT NULL DEFAULT FALSE,
      created_at BIGINT NOT NULL, PRIMARY KEY (lo, hi))`);
    // Messenger: @Handle als Kurzlink (/chat/?Name). Eindeutig (ohne Groß/Klein), je Profil genau einer.
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_handles (
      handle TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, display TEXT NOT NULL, updated_at BIGINT NOT NULL)`);
    // Messenger: "darf von meinen EinStern-Freunden empfohlen werden" (nur wer hier steht, kann empfohlen werden)
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_rec (code TEXT PRIMARY KEY, created_at BIGINT NOT NULL)`);
    // Messenger: "öffentlich per Link empfehlbar" + optionaler Empfehlungstext (max. 300 Zeichen)
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_pubrec (code TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '', created_at BIGINT NOT NULL)`);
    // Messenger: grobes "zuletzt online" – nur für Profile, die es selbst eingeschaltet haben (gegenseitig).
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_seen (code TEXT PRIMARY KEY, last_ms BIGINT NOT NULL)`);
    // Messenger: Lesesterne ⭐ – nur wenn BEIDE es eingeschaltet haben. Gespeichert wird nur die Zeitmarke der Nachricht, nie der Inhalt.
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_rd (code TEXT PRIMARY KEY, created_at BIGINT NOT NULL)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_reads (
      sender TEXT NOT NULL, reader TEXT NOT NULL, ts BIGINT NOT NULL, created_at BIGINT NOT NULL,
      PRIMARY KEY (sender, reader, ts))`);
    // Messenger: auf welchen Geräten/Apps ist diese ID gerade angemeldet (nur zufällige Geräte-Kennung, keine Gerätedaten)
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_devices (
      code TEXT NOT NULL, dev TEXT NOT NULL, last_ms BIGINT NOT NULL, replaced BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (code, dev))`);
    // Messenger: gelöschte IDs (nur der Code + Zeitpunkt), damit Kontakte "Konto gelöscht" sehen und ihren Chat selbst aufräumen können
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_gone (code TEXT PRIMARY KEY, at BIGINT NOT NULL)`);
    // Messenger: Bilder über den Server. Der Server speichert nur verschlüsselte Blobs (Ende-zu-Ende, Schlüssel nur auf den Geräten).
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_pubkeys (code TEXT PRIMARY KEY, pub TEXT NOT NULL, at BIGINT NOT NULL)`);
    await pool.query(`ALTER TABLE messenger_pubkeys ADD COLUMN IF NOT EXISTS e2e INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_images (
      id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, blob BYTEA NOT NULL, size INTEGER NOT NULL, created_at BIGINT NOT NULL)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS messenger_images_rcpt ON messenger_images (recipient)`);
    // Easter-Egg-Rang (nur die Anzahl gefundener Eier, freiwillig – Eier-Lotse ab 3). Kein Inhalt, keine Zeit.
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_eggs (code TEXT PRIMARY KEY, n INTEGER NOT NULL, at BIGINT NOT NULL)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_mood (code TEXT PRIMARY KEY, em TEXT NOT NULL, col TEXT NOT NULL, until_ms BIGINT)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS messenger_img_log (sender TEXT NOT NULL, at BIGINT NOT NULL)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS messenger_img_log_s ON messenger_img_log (sender, at)`);
    await pool.query(`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS last_visit BIGINT`);
    // Länder getrennt (ES/DE/…): Bestand ist Spanien → Default 'ES'
    await pool.query(`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS country TEXT DEFAULT 'ES'`);
    await pool.query(`ALTER TABLE user_spots ADD COLUMN IF NOT EXISTS country TEXT DEFAULT 'ES'`);
    await pool.query(
      `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS looking_for TEXT`,
    );
    await pool.query(
      `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS help_mode TEXT`,
    );
    await pool.query(
      `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS help_category TEXT`,
    );
    await pool.query(
      `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS avatar TEXT`,
    );
    await pool
      .query(
        `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS avatar_status TEXT DEFAULT 'pending'`,
      )
      .catch(() => {});
    await pool.query(
      `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS wish_tags TEXT`,
    );
    await pool.query(
      `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS offer_tags TEXT`,
    );
    await pool
      .query(`ALTER TABLE user_spots ADD COLUMN IF NOT EXISTS image TEXT`)
      .catch(() => {});
    await pool
      .query(`ALTER TABLE user_spots ADD COLUMN IF NOT EXISTS description TEXT`)
      .catch(() => {});
    await pool
      .query(
        `ALTER TABLE user_spots ADD COLUMN IF NOT EXISTS image_status TEXT DEFAULT 'pending'`,
      )
      .catch(() => {});
    await pool
      .query(`ALTER TABLE user_spots ADD COLUMN IF NOT EXISTS client_id TEXT`)
      .catch(() => {});
    await pool
      .query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_spots_client ON user_spots(code, client_id) WHERE client_id IS NOT NULL`,
      )
      .catch((e) => console.error("idx_user_spots_client:", e.message));
    console.log("✅ v15.0 – Alle Spalten bereit (inkl. SpotCache)");
  } catch (e) {
    console.log(
      "ℹ️ Spalten existieren bereits oder konnten nicht angelegt werden",
    );
  }

  // Wochen-Spots – privater 7-Tage-Spot mit teilbarem Link
  await pool.query(`
    CREATE TABLE IF NOT EXISTS weekly_spots (
      id             SERIAL PRIMARY KEY,
      token          TEXT UNIQUE NOT NULL,
      code           TEXT NOT NULL,
      name           TEXT NOT NULL,
      category       TEXT,
      description    TEXT,
      lat            DOUBLE PRECISION NOT NULL,
      lng            DOUBLE PRECISION NOT NULL,
      meeting_at     BIGINT,
      expires_at     BIGINT NOT NULL,
      created_at     BIGINT NOT NULL,
      checkin_count  INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_weekly_token      ON weekly_spots(token);
    CREATE INDEX IF NOT EXISTS idx_weekly_code       ON weekly_spots(code);
    CREATE INDEX IF NOT EXISTS idx_weekly_expires    ON weekly_spots(expires_at);
  `);

  // Push-Subscriptions für Web-Push-Benachrichtigungen
  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id         SERIAL PRIMARY KEY,
      code       TEXT NOT NULL,
      endpoint   TEXT NOT NULL,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(code, endpoint)
    );
    CREATE INDEX IF NOT EXISTS idx_push_code ON push_subscriptions(code);
  `);

  // ── WayPoint Caching ─────────────────────────────────────────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wp_routes (
      id          SERIAL PRIMARY KEY,
      code        TEXT NOT NULL,
      name        TEXT NOT NULL,
      description TEXT,
      difficulty  SMALLINT NOT NULL DEFAULT 1 CHECK (difficulty BETWEEN 1 AND 5),
      published   BOOLEAN NOT NULL DEFAULT false,
      play_count  INTEGER NOT NULL DEFAULT 0,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_wpr_code      ON wp_routes(code);
    CREATE INDEX IF NOT EXISTS idx_wpr_published ON wp_routes(published);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wp_waypoints (
      id             SERIAL PRIMARY KEY,
      route_id       INTEGER NOT NULL REFERENCES wp_routes(id) ON DELETE CASCADE,
      order_index    SMALLINT NOT NULL,
      lat            DOUBLE PRECISION NOT NULL,
      lng            DOUBLE PRECISION NOT NULL,
      question       TEXT NOT NULL,
      option_a       TEXT NOT NULL,
      option_b       TEXT NOT NULL,
      option_c       TEXT NOT NULL,
      correct_option CHAR(1) NOT NULL CHECK (correct_option IN ('a','b','c')),
      UNIQUE(route_id, order_index)
    );
    CREATE INDEX IF NOT EXISTS idx_wpw_route ON wp_waypoints(route_id);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wp_progress (
      id                  SERIAL PRIMARY KEY,
      route_id            INTEGER NOT NULL,
      player_code         TEXT NOT NULL,
      current_index       SMALLINT NOT NULL DEFAULT 0,
      started_at          BIGINT NOT NULL,
      last_activity_at    BIGINT NOT NULL,
      UNIQUE(route_id, player_code)
    );
    CREATE INDEX IF NOT EXISTS idx_wpp_player ON wp_progress(player_code);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wp_completions (
      id           SERIAL PRIMARY KEY,
      route_id     INTEGER NOT NULL,
      player_code  TEXT NOT NULL,
      time_seconds INTEGER NOT NULL,
      completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(route_id, player_code)
    );
    CREATE INDEX IF NOT EXISTS idx_wpc_route  ON wp_completions(route_id);
    CREATE INDEX IF NOT EXISTS idx_wpc_player ON wp_completions(player_code);
  `);

  // Live Spots – mobile Profil-Spots für Creator die sich bewegen
  await pool.query(`
    CREATE TABLE IF NOT EXISTS live_spots (
      id             SERIAL PRIMARY KEY,
      token          TEXT UNIQUE NOT NULL,
      creator_code   TEXT NOT NULL,
      name           TEXT NOT NULL,
      description    TEXT,
      category       TEXT,
      avatar         TEXT,
      status         TEXT NOT NULL DEFAULT 'offline',
      lat            DOUBLE PRECISION,
      lng            DOUBLE PRECISION,
      location_note  TEXT,
      stream_url     TEXT,                    -- HLS .m3u8 URL wenn Creator streamt
      follower_count INTEGER NOT NULL DEFAULT 0,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_ls_creator ON live_spots(creator_code);
    CREATE INDEX IF NOT EXISTS idx_ls_status  ON live_spots(status);
    CREATE INDEX IF NOT EXISTS idx_ls_token   ON live_spots(token);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS live_followers (
      id           SERIAL PRIMARY KEY,
      live_spot_id INTEGER NOT NULL REFERENCES live_spots(id) ON DELETE CASCADE,
      follower_code TEXT NOT NULL,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(live_spot_id, follower_code)
    );
    CREATE INDEX IF NOT EXISTS idx_lf_spot   ON live_followers(live_spot_id);
    CREATE INDEX IF NOT EXISTS idx_lf_follower ON live_followers(follower_code);
  `);

  // Letzter bekannter Standort der Nutzer – für 10km Push-Filter
  await pool
    .query(
      `
    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS last_lat  DOUBLE PRECISION;
    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS last_lng  DOUBLE PRECISION;
    ALTER TABLE profiles ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ;
  `,
    )
    .catch(() => {});

  await pool.query(`
  ALTER TABLE wp_waypoints ADD COLUMN IF NOT EXISTS question_type TEXT NOT NULL DEFAULT 'multiple_choice'
    CHECK (question_type IN ('multiple_choice','freitext','foto'));
  ALTER TABLE wp_waypoints ALTER COLUMN option_a DROP NOT NULL;
  ALTER TABLE wp_waypoints ALTER COLUMN option_b DROP NOT NULL;
  ALTER TABLE wp_waypoints ALTER COLUMN option_c DROP NOT NULL;
  ALTER TABLE wp_waypoints ALTER COLUMN correct_option DROP NOT NULL;
  ALTER TABLE wp_waypoints ADD COLUMN IF NOT EXISTS correct_text TEXT;
`);

  // stream_url für bestehende live_spots Tabellen
  await pool
    .query(
      `
    ALTER TABLE live_spots ADD COLUMN IF NOT EXISTS stream_url TEXT;
  `,
    )
    .catch(() => {});

  console.log("✅ Datenbank-Tabellen bereit");
}

// ---------- Standort-Cache (RAM, 2-Min TTL) ----------
const locationCache = new Map();

// Zähler der verfolgt wie oft der Interval bereits gefeuert hat.
// Damit können wir seltene Aufgaben (z.B. täglich) von häufigen
// (z.B. alle 2 Minuten) trennen – ohne zwei separate setInterval-Timer.
let cleanupTickCount = 0;

setInterval(async () => {
  const now = Date.now();
  cleanupTickCount++;

  // ── ALLE 2 MINUTEN: RAM-Cache bereinigen ────────────────────────────────
  // Der locationCache wächst mit jedem Online-Nutzer – ohne Cleanup würde
  // er über Zeit den Arbeitsspeicher des Servers füllen.
  for (const [key, data] of locationCache.entries()) {
    if (now - data.ts > 120000) locationCache.delete(key);
  }

  // ── ALLE 2 MINUTEN: Einladungen ohne Check-in nach Ende des Zeitfensters bei beiden löschen
  await purgeMissedInvites();

  // ── ALLE 2 MINUTEN: Einladungen im RAM bereinigen ───────────────────────
  // Einladungen älter als 2 Stunden aus dem RAM löschen (bereits vorhanden)
  for (const code of Object.keys(invites)) {
    invites[code] = invites[code].filter(
      (i) => now - i.ts < 2 * 60 * 60 * 1000,
    );
    if (invites[code].length === 0) delete invites[code];
  }

  // ── ALLE 7 TAGE (= 5040 Ticks × 2 Min): Datenbank-Cleanup ──────────────
  // Wir führen schwere Datenbankoperationen nicht alle 2 Minuten aus,
  // sondern nur täglich. 720 Ticks × 2 Minuten = genau 24 Stunden.
  // Der Modulo-Operator % gibt den Rest einer Division zurück:
  // cleanupTickCount % 720 === 0 ist nur dann true wenn der Zähler
  // ein genaues Vielfaches von 720 ist – also genau alle 24 Stunden.
  const isDaily = cleanupTickCount % 720 === 0;

  if (isDaily) {
    console.log("🗓️ Täglicher Datenbank-Cleanup startet…");

    // ── Abgelaufene Einladungen auf 'expired' setzen ──────────────────────
    // Wir löschen sie NICHT sofort – der Nutzer soll seine vergangenen
    // Treffen noch bis zu 30 Tage sehen können (Strategie 2).
    try {
      const r = await pool.query(
        `UPDATE spot_cache_invites
         SET status = 'expired'
         WHERE time_end < $1
           AND status IN ('pending', 'accepted')`,
        [now],
      );
      if (r.rowCount > 0)
        console.log(`🗂️ ${r.rowCount} Einladungen auf 'expired' gesetzt`);
    } catch (e) {
      console.error("Cleanup invites (expire):", e.message);
    }

    // Alte Wochen‑Spots löschen (abgelaufen)
    try {
      const r = await pool.query(
        `DELETE FROM weekly_spots WHERE expires_at < $1`,
        [Date.now()],
      );
      if (r.rowCount > 0)
        console.log(`🧹 ${r.rowCount} abgelaufene Wochen-Spots gelöscht`);
    } catch (e) {
      console.error("Cleanup weekly_spots:", e.message);
    }

    // ── Wirklich alte Einladungen endgültig löschen (>30 Tage) ───────────
    // Erst nach 30 Tagen werden die archivierten Einladungen wirklich
    // aus der Datenbank entfernt. Das hält die Tabelle langfristig klein.
    try {
      const cutoff = now - 30 * 24 * 60 * 60 * 1000;
      const r = await pool.query(
        `DELETE FROM spot_cache_invites
         WHERE status = 'expired'
           AND time_end < $1`,
        [cutoff],
      );
      if (r.rowCount > 0)
        console.log(`🗑️ ${r.rowCount} alte Einladungen gelöscht (>30 Tage)`);
    } catch (e) {
      console.error("Cleanup invites (delete):", e.message);
    }

    // ── Alte Missed Calls löschen ─────────────────────────────────────────
    try {
      const r = await pool.query(
        `DELETE FROM missed_calls WHERE created_at < NOW() - INTERVAL '7 days'`,
      );
      if (r.rowCount > 0)
        console.log(`🧹 ${r.rowCount} alte Missed Calls gelöscht`);
    } catch (e) {
      console.error("Cleanup missed_calls:", e.message);
    }

    // ── Messenger-Bilder: nach 48 h weg, auch wenn nie abgeholt ───────────
    try {
      await pool.query("DELETE FROM messenger_images WHERE created_at < $1", [Date.now() - 48 * 3600 * 1000]);
      await pool.query("DELETE FROM messenger_img_log WHERE at < $1", [Date.now() - 48 * 3600 * 1000]);
    } catch (e) {
      console.error("Cleanup messenger_images:", e.message);
    }

    // ── Alte Offline-Nachrichten löschen ──────────────────────────────────
    try {
      const r = await pool.query(
        `DELETE FROM offline_messages WHERE created_at < NOW() - INTERVAL '7 days'`,
      );
      if (r.rowCount > 0)
        console.log(`🧹 ${r.rowCount} alte Offline-Nachrichten gelöscht`);
    } catch (e) {
      console.error("Cleanup offline_messages:", e.message);
    }

    // ── Gast-Profile ohne Aktivität (7 Tage) ──────────────────────────────
    try {
      const n = await cleanupGuestProfiles(now);
      if (n > 0) console.log(`🧹 ${n} inaktive Gast-Profile gelöscht`);
    } catch (e) {
      console.error("Cleanup Gast-Profile:", e.message);
    }

    // ── Inaktive Profile löschen ──────────────────────────────────────────
    try {
      const n = await cleanupInactiveProfiles(now);
      if (n > 0) console.log(`🧹 ${n} inaktive Profile gelöscht`);
    } catch (e) {
      console.error("Cleanup profiles:", e.message);
    }

    console.log("✅ Täglicher Cleanup abgeschlossen");
  }
}, 120000); // alle 2 Minuten

// ---------- Antispam ----------
// Antwort/Zitat: erste Zeile "↩ <Auszug> ⟨m|o⟩" (m = vom Absender, o = vom Empfänger), danach die eigentliche Nachricht.
// Auszug (max. 80) und Text werden getrennt begrenzt, damit ein Zitat den Platz für die Antwort nicht auffrisst.
// Sprachnachricht nutzt dieselbe verschlüsselte Ablage wie Bilder: Chat-Nachricht "🎤VOX|<id>|<sekunden>|<ts>" (Marker unten als Literal, damit die Test-Ausschnitte ohne Konstante laufen)
const MSGR_IMG_MARK = "🖼IMG|"; // Chat-Nachricht mit Verweis auf ein Bild auf dem Server: 🖼IMG|<id>|<ts>
const QUOTE_RE = /^↩ ([^\n]{0,100}?) ⟨([mo])⟩\n([\s\S]*)$/;
function sanitizeCore(text, max) {
  return text
    .replace(/https?:\/\/\S+/gi, "[Link entfernt]")
    .replace(/\S+@\S+\.\S+/gi, "[E-Mail entfernt]")
    .slice(0, max)
    .trim();
}
function stripQuote(text) {
  const m = String(text || "").match(QUOTE_RE);
  return m ? m[3] : String(text || "");
}
function sanitizeMessage(text) {
  if (!text || typeof text !== "string") return "";
  const m = text.match(QUOTE_RE);
  if (m) {
    const body = sanitizeCore(m[3], OFFLINE_MSG_MAX);
    if (!body) return "";
    return `↩ ${sanitizeCore(m[1], 80)} ⟨${m[2]}⟩\n${body}`;
  }
  return sanitizeCore(text, OFFLINE_MSG_MAX);
}

// ══════════════════════════════════════════════════════════════════════════════
// COMMUNITY PROFILE
// ══════════════════════════════════════════════════════════════════════════════

app.get("/api/profiles", async (req, res) => {
  const spot = req.query.spot || "gay";
  const now = Date.now();
  try {
    const { rows } = await pool.query(
      `SELECT code, name, age, region, province, city,
              orientation, role, trans, crossdresser,
              looking_for AS "lookingFor",
              help_mode AS "helpMode",
              help_category AS "helpCategory",
              category, bio,
              wish_tags, offer_tags,
              last_seen, updated_at AS ts, visible_until,
              (COALESCE(last_seen, 0) > $2) AS is_online,
              (SELECT COUNT(*) FROM profile_comments WHERE profile_code = p.code AND profile_spot = p.spot) AS comment_count
       FROM profiles p
       WHERE spot = $1 AND visible_until > $2
       ORDER BY is_online DESC, updated_at DESC`,
      [spot, now],
    );
    res.json(
      rows.map((r) => ({
        ...decryptProfile(r),
        commentCount: parseInt(r.comment_count) || 0,
      })),
    );
  } catch (e) {
    console.error("GET /api/profiles:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.post("/api/profile", async (req, res) => {
  const {
    code,
    name,
    age,
    region,
    province,
    city,
    orientation,
    role,
    trans,
    crossdresser,
    category,
    bio,
    lookingFor,
    helpMode,
    helpCategory,
    wishTags,
    offerTags,
    avatar, // ← NEU: optional Base64‑Avatar
    token,
    spot = "gay",
    guest,
    country,
  } = req.body;
  const isGuest = guest === true;
  const ctry = /^[A-Za-z]{2}$/.test(String(country || "")) ? String(country).toUpperCase() : null;

  if (!code || !name || !region) {
    return res.status(400).json({ error: "Pflichtfelder: code, name, region" });
  }

  const now = Date.now();
  const visibleUntil = now + OFFLINE_VISIBLE_MS;

  try {
    const existing = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2",
      [code, spot],
    );

    let globalToken = null;
    if (!existing.rows.length || !existing.rows[0]?.token) {
      const gc = await pool.query(
        "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
        [code],
      );
      if (gc.rows.length > 0) globalToken = gc.rows[0].token;
    }

    let profileToken;

    if (existing.rows.length > 0) {
      // UPDATE
      const storedToken = existing.rows[0].token || globalToken;
      if (!token) {
        profileToken = storedToken || crypto.randomBytes(32).toString("hex");
      } else {
        const allTok = await pool.query(
          "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
          [code],
        );
        const tokenOk = allTok.rows.some((r) => r.token === token);
        if (storedToken && !tokenOk) {
          return res.status(403).json({ error: "Ungültiger Token" });
        }
        profileToken = token;
      }

      await pool.query(
        `UPDATE profiles SET
          name=$1, age=$2, region=$3, province=$4, city=$5,
          orientation=$6, role=$7, trans=$8, crossdresser=$9,
          looking_for=$10,
          help_mode=$11, help_category=$12,
          category=$13, bio=$14,
          wish_tags=$15, offer_tags=$16,
          avatar        = COALESCE($21, avatar),
          avatar_status = CASE WHEN $21 IS NOT NULL THEN 'pending' ELSE avatar_status END,
          updated_at=$17, visible_until=$18, guest=$22,
          country = COALESCE($23, country)
         WHERE code=$19 AND spot=$20`,
        [
          encrypt(name),
          age || null,
          region,
          province || null,
          city || null,
          encrypt(orientation) || null,
          encrypt(role) || null,
          !!trans,
          !!crossdresser,
          encrypt(lookingFor) || null,
          encrypt(helpMode) || null,
          encrypt(helpCategory) || null,
          encrypt(category) || null,
          encrypt(bio) || null,
          encrypt(JSON.stringify(wishTags || [])),
          encrypt(JSON.stringify(offerTags || [])),
          now,
          visibleUntil,
          code,
          spot,
          avatar || null, // $21
          isGuest, // $22 – ein gespeichertes Vollprofil ist kein Gast mehr
          ctry, // $23 – nur setzen wenn mitgeschickt
        ],
      );
    } else {
      // INSERT
      profileToken = crypto.randomBytes(32).toString("hex");
      await pool.query(
        `INSERT INTO profiles
          (code, spot, name, age, region, province, city,
           orientation, role, trans, crossdresser, looking_for,
           help_mode, help_category, category, bio,
           wish_tags, offer_tags,
           avatar, avatar_status,
           token, updated_at, visible_until, guest, last_visit, country)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$22,$25)`,
        [
          code,
          spot,
          encrypt(name),
          age || null,
          region,
          province || null,
          city || null,
          encrypt(orientation) || null,
          encrypt(role) || null,
          !!trans,
          !!crossdresser,
          encrypt(lookingFor) || null,
          encrypt(helpMode) || null,
          encrypt(helpCategory) || null,
          encrypt(category) || null,
          encrypt(bio) || null,
          encrypt(JSON.stringify(wishTags || [])),
          encrypt(JSON.stringify(offerTags || [])),
          avatar || null,
          avatar ? "pending" : null,
          profileToken,
          now,
          visibleUntil,
          isGuest,
          ctry || "ES",
        ],
      );
    }

    res.json({ success: true, token: profileToken, visibleUntil });
  } catch (e) {
    console.error("POST /api/profile:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.delete("/api/profile/:code", async (req, res) => {
  const { code } = req.params;
  const token = req.body?.token || req.headers["x-spotme-token"];
  const spot = req.body?.spot || req.query.spot || "gay";

  try {
    const existing = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2",
      [code, spot],
    );
    if (!existing.rows.length)
      return res.status(404).json({ error: "Nicht gefunden" });

    const allTokens = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    const tokenValid = allTokens.rows.some((r) => r.token === token);
    if (!token || !tokenValid) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }

    await pool.query(
      "UPDATE profiles SET visible_until = 0 WHERE code = $1 AND spot = $2",
      [code, spot],
    );
    locationCache.delete(code + ":" + spot);
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/profile:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.get("/api/profile/:code", async (req, res) => {
  const code = normCode(req.params.code);
  const spot = req.query.spot || "gay";
  try {
    const { rows } = await pool.query(
      `SELECT code, name, age, region, province, city,
              orientation, role, trans, crossdresser,
              looking_for AS "lookingFor",
              category, bio,
              wish_tags, offer_tags,
              updated_at AS ts, visible_until
       FROM profiles WHERE code = $1 AND spot = $2`,
      [code, spot],
    );
    if (!rows.length) return res.status(404).json({ error: "Nicht gefunden" });
    const out = decryptProfile(rows[0]);
    if (spot === "messenger") {
      // @Handle (öffentlich, freiwillig gewählt) – damit Kontakte ihn im Chat anzeigen können
      const h = await pool.query("SELECT display FROM messenger_handles WHERE code=$1", [code]);
      out.handle = h.rows[0]?.display || null;
      const rc = await pool.query("SELECT 1 FROM messenger_rec WHERE code=$1", [code]);
      out.rec = rc.rows.length > 0;
      const pr = await pool.query("SELECT text FROM messenger_pubrec WHERE code=$1", [code]);
      out.pub = pr.rows.length > 0; out.pubtext = pr.rows[0]?.text || "";
      const eg = await pool.query("SELECT n FROM messenger_eggs WHERE code=$1", [code]);
      out.eggs = eg.rows[0]?.n || 0; // gefundene Easter Eggs (nur wenn der Nutzer den Rang zeigt)
    }
    res.json(out);
  } catch (e) {
    console.error("GET /api/profile/:code:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── AUTH-VERIFY FÜR SPOT MESSENGER (eigenständige Chat-App) ──────────────────
// GET /api/profile/:code prüft den Token NICHT (dient dem öffentlichen
// Profil-Browsing in SpotMe Caching, wo Token fremder Nutzer nicht bekannt sind).
// Für den Chat-Login brauchen wir echte Verifikation → eigener Endpoint.
// ── SPOT MESSENGER SELBST-REGISTRIERUNG ────────────────────────────────────
// Für Nutzer, die den Messenger eigenständig (ohne bestehendes SpotMe
// Caching Profil) zum ersten Mal öffnen. Erzeugt Code+Token automatisch,
// legt einen minimalen Profil-Eintrag an (nur name Pflicht, Rest bleibt
// leer/ungenutzt) – reicht damit /api/auth/verify & Co. normal funktionieren.
// Messenger-IDs: 6 gut lesbare Buchstaben, angezeigt als "abc-def" (gespeichert ohne Bindestrich).
// Caching-Codes sind Ziffern → keine Überschneidung, Messenger und Caching bleiben getrennte Profile.
const MSG_ALPHABET = "abcdefghjkmnpqrstuvwxyz";
function generateMessengerCode() {
  let c = "";
  for (let i = 0; i < 6; i++) c += MSG_ALPHABET[crypto.randomInt(MSG_ALPHABET.length)];
  return c;
}
// "ABC-def", " abc def " → "abcdef"; Ziffern-Codes bleiben unverändert
function normCode(v) {
  const t = String(v == null ? "" : v).trim();
  const m = t.toLowerCase().replace(/[\s-]/g, "");
  return /^[a-z]{6}$/.test(m) ? m : t;
}
const isMsgCode = (c) => /^[a-z]{6}$/.test(String(c || ""));

// ── Spam-Schutz Messenger ────────────────────────────────────────────────
const MSGR_FIRST_LIMIT = 3;      // unbeantwortete Nachrichten an einen neuen Kontakt
const MSGR_NEW_PER_DAY = 20;     // neue, unbeantwortete Erstkontakte pro Profil und 24 h
const MSGR_REG_PER_HOUR = 5;     // neue Profile pro IP und Stunde
const MSGR_REG_PER_DAY = 15;     // neue Profile pro IP und 24 h
const msgrRegHits = new Map();   // ip -> [timestamps]
let msgrIpSourceLogged = false;
function clientIpFor(req) {
  const h = req.headers || {};
  const xff = String(h["x-forwarded-for"] || "").split(",")[0].trim();
  const pick = [["cf-connecting-ip", h["cf-connecting-ip"]], ["true-client-ip", h["true-client-ip"]],
    ["x-real-ip", h["x-real-ip"]], ["x-forwarded-for", xff]].find(([, v]) => v);
  if (!msgrIpSourceLogged) { msgrIpSourceLogged = true; console.log(`🌐 Messenger IP-Quelle: ${pick ? pick[0] : "req.ip"}`); }
  return String(pick ? pick[1] : req.ip || "unknown").trim();
}
// true = erlaubt (und gezählt), false = Limit erreicht
function msgrRegAllowed(ip, now = Date.now()) {
  const day = (msgrRegHits.get(ip) || []).filter((t) => now - t < 86400000);
  const hour = day.filter((t) => now - t < 3600000);
  if (hour.length >= MSGR_REG_PER_HOUR || day.length >= MSGR_REG_PER_DAY) { msgrRegHits.set(ip, day); return false; }
  day.push(now); msgrRegHits.set(ip, day);
  if (msgrRegHits.size > 5000) for (const [k, v] of msgrRegHits) if (!v.some((t) => now - t < 86400000)) msgrRegHits.delete(k);
  return true;
}
// Aktiver Chat: wer gerade im Chatfenster mit X ist (kommt beim Abholen mit), bekommt von X keinen Push
const msgrActive = new Map(); // code -> { partner, ts }
// "zuletzt online": höchstens alle 10 Min. je Profil schreiben, und nur wenn der Nutzer es eingeschaltet hat (Zeile existiert)
const msgrSeenTouched = new Map();
function msgrTouchSeen(code) {
  const now = Date.now();
  if (now - (msgrSeenTouched.get(code) || 0) < 10 * 60 * 1000) return;
  msgrSeenTouched.set(code, now);
  pool.query("UPDATE messenger_seen SET last_ms=$2 WHERE code=$1", [code, now]).catch(() => {});
}
setInterval(() => { const n = Date.now(); for (const [k, v] of msgrSeenTouched) if (n - v > 3600000) msgrSeenTouched.delete(k); }, 3600000).unref();
// ── Hintergrund-Verbindung der APK (Long-Poll, nur Messenger) ────────────────
// Der Android-Dienst fragt /api/messenger/wait und bekommt sofort Antwort, sobald eine
// neue Nachricht eingeht. Es wird nichts als gelesen markiert und "zuletzt online" nicht berührt.
const msgrWaiters = new Map(); // code -> Set<fn>
function msgrWake(code) {
  const set = msgrWaiters.get(code);
  if (!set) return;
  msgrWaiters.delete(code);
  for (const fn of set) { try { fn(); } catch {} }
}
const MSGR_WAIT_MS = 25000;
const MSGR_ACTIVE_TTL = 15000;
function msgrIsActiveWith(code, partner) {
  const a = msgrActive.get(code);
  if (!a) return false;
  if (Date.now() - a.ts > MSGR_ACTIVE_TTL) { msgrActive.delete(code); return false; }
  return a.partner === partner;
}
setInterval(() => { const n = Date.now(); for (const [k, v] of msgrActive) if (n - v.ts > MSGR_ACTIVE_TTL) msgrActive.delete(k); }, 60000).unref();
// Datenschutz: zugestellte (bestätigte) Messenger-Nachrichten nach 1 Stunde vom Server löschen – nicht erst nach 7 Tagen.
// (1 h Puffer für Wiederholungen mit client_id; nicht abgeholte bleiben höchstens 7 Tage.)
setInterval(async () => {
  try {
    const r = await pool.query("DELETE FROM offline_messages WHERE spot_type='messenger_chat' AND read = TRUE AND created_at < NOW() - INTERVAL '1 hour'");
    if (r.rowCount > 0) console.log(`🧹 ${r.rowCount} zugestellte Messenger-Nachrichten gelöscht`);
  } catch (e) { console.error("Cleanup zugestellte Messenger-Nachrichten:", e.message); }
}, 10 * 60 * 1000).unref();
const MSGR_CLOSED_MARK = "__SM_CLOSED__"; // Hinweis-Nachricht an den Partner beim Beenden

// Prüft/zählt eine Nachricht von sender an recipient. Rückgabe:
//  {ok:true, pending:{used,limit}|null}  oder  {ok:false, status, code, error}
async function messengerGate(sender, recipient) {
  const cl = await pool.query("SELECT 1 FROM messenger_closed WHERE owner=$1 AND other=$2 LIMIT 1", [recipient, sender]);
  if (cl.rows.length) {
    return { ok: false, status: 403, code: "closed", error: "Dein Kontakt möchte den Chat nicht weiterführen" };
  }
  // Wer selbst beendet hatte und jetzt schreibt, öffnet den Chat wieder (frischer Start)
  const re = await pool.query("DELETE FROM messenger_closed WHERE owner=$1 AND other=$2", [sender, recipient]);
  if (re.rowCount) await pool.query("DELETE FROM messenger_pairs WHERE lo=$1 AND hi=$2", [sender < recipient ? sender : recipient, sender < recipient ? recipient : sender]);

  const lo = sender < recipient ? sender : recipient, hi = sender < recipient ? recipient : sender;
  const r = await pool.query("SELECT initiator, answered, init_cnt FROM messenger_pairs WHERE lo=$1 AND hi=$2", [lo, hi]);
  if (!r.rows.length) {
    const since = Date.now() - 86400000;
    const d = await pool.query("SELECT COUNT(*) AS c FROM messenger_pairs WHERE initiator=$1 AND answered=FALSE AND created_at>$2", [sender, since]);
    if (Number(d.rows[0].c) >= MSGR_NEW_PER_DAY) {
      return { ok: false, status: 429, code: "daily", error: "Heute zu viele neue Kontakte angeschrieben – bitte später wieder" };
    }
    const ins = await pool.query(
      "INSERT INTO messenger_pairs (lo,hi,initiator,answered,init_cnt,created_at) VALUES ($1,$2,$3,FALSE,1,$4) ON CONFLICT DO NOTHING",
      [lo, hi, sender, Date.now()]);
    if (ins.rowCount) return { ok: true, pending: { used: 1, limit: MSGR_FIRST_LIMIT } };
    return messengerGate(sender, recipient); // parallel angelegt → erneut prüfen
  }
  const row = r.rows[0];
  if (row.answered) return { ok: true, pending: null };
  if (row.initiator !== sender) {
    await pool.query("UPDATE messenger_pairs SET answered=TRUE WHERE lo=$1 AND hi=$2", [lo, hi]);
    return { ok: true, pending: null };
  }
  const up = await pool.query(
    "UPDATE messenger_pairs SET init_cnt=init_cnt+1 WHERE lo=$1 AND hi=$2 AND init_cnt<$3 RETURNING init_cnt",
    [lo, hi, MSGR_FIRST_LIMIT]);
  if (!up.rowCount) {
    return { ok: false, status: 429, code: "limit", error: `Erst nach einer Antwort kannst du weiterschreiben (max. ${MSGR_FIRST_LIMIT} Nachrichten)`, pending: { used: MSGR_FIRST_LIMIT, limit: MSGR_FIRST_LIMIT } };
  }
  return { ok: true, pending: { used: up.rows[0].init_cnt, limit: MSGR_FIRST_LIMIT } };
}

// Kontakt beenden: Partner kann nicht mehr schreiben, sieht einen freundlichen Hinweis; nur der Beender kann es wieder öffnen (durch Schreiben)
app.post("/api/messenger/close", async (req, res) => {
  const code = normCode(req.body?.code);
  const partner = normCode(req.body?.partner);
  const token = String(req.body?.token || "");
  if (!isMsgCode(code) || !isMsgCode(partner) || !token || code === partner) return res.status(400).json({ error: "code, partner und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    await pool.query("INSERT INTO messenger_closed (owner, other, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [code, partner, Date.now()]);
    await pool.query("DELETE FROM messenger_pairs WHERE lo=$1 AND hi=$2", [code < partner ? code : partner, code < partner ? partner : code]);
    await pool.query("DELETE FROM messenger_verified WHERE lo=$1 AND hi=$2", [code < partner ? code : partner, code < partner ? partner : code]);
    // noch nicht abgeholte Nachrichten des Partners an mich verwerfen
    await pool.query("DELETE FROM offline_messages WHERE recipient=$1 AND sender_code=$2 AND spot_type='messenger_chat'", [code, partner]);
    // Hinweis für den Partner (läuft über das normale Abholen, auch wenn er gerade offline ist; kein Push)
    const exists = await pool.query("SELECT 1 FROM profiles WHERE code=$1 LIMIT 1", [partner]);
    if (exists.rows.length) {
      await pool.query(
        "INSERT INTO offline_messages (recipient, sender_code, sender_name, message, spot_type) VALUES ($1,$2,$3,$4,'messenger_chat')",
        [partner, code, encrypt(code), encrypt(MSGR_CLOSED_MARK)]);
    }
    res.json({ success: true });
  } catch (e) {
    console.error("POST /api/messenger/close:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Besiegelung (goldenes ✦): jede Seite bestätigt für sich; zählt erst, wenn beide bestätigt haben. on=false hebt auf.
app.post("/api/messenger/verify", async (req, res) => {
  // Sammel-Abgleich: das Gerät meldet alle lokal EinStern-Freunde (selbstheilend, falls eine Einzelmeldung verloren ging)
  if (Array.isArray(req.body?.partners)) {
    const code = normCode(req.body?.code);
    const token = String(req.body?.token || "");
    if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
    try {
      if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
      let n = 0;
      for (const raw of req.body.partners.slice(0, 300)) {
        const partner = normCode(raw);
        if (!isMsgCode(partner) || partner === code) continue;
        const exists = await pool.query("SELECT 1 FROM profiles WHERE code=$1 LIMIT 1", [partner]);
        if (!exists.rows.length) continue;
        const lo = code < partner ? code : partner, hi = code < partner ? partner : code;
        const mine = code === lo ? "lo_ok" : "hi_ok";
        await pool.query(
          `INSERT INTO messenger_verified (lo, hi, ${mine}, created_at) VALUES ($1,$2,TRUE,$3)
           ON CONFLICT (lo, hi) DO UPDATE SET ${mine}=TRUE`, [lo, hi, Date.now()]);
        n++;
      }
      return res.json({ success: true, synced: n });
    } catch (e) {
      console.error("POST /api/messenger/verify (sync):", e.message);
      return res.status(500).json({ error: "Datenbankfehler" });
    }
  }
  const code = normCode(req.body?.code);
  const partner = normCode(req.body?.partner);
  const token = String(req.body?.token || "");
  const on = req.body?.on !== false;
  if (!isMsgCode(code) || !isMsgCode(partner) || !token || code === partner) return res.status(400).json({ error: "code, partner und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    const lo = code < partner ? code : partner, hi = code < partner ? partner : code;
    if (!on) {
      await pool.query("DELETE FROM messenger_verified WHERE lo=$1 AND hi=$2", [lo, hi]);
      return res.json({ success: true, both: false });
    }
    const exists = await pool.query("SELECT 1 FROM profiles WHERE code=$1 LIMIT 1", [partner]);
    if (!exists.rows.length) return res.status(404).json({ error: "Kontakt nicht gefunden" });
    const mine = code === lo ? "lo_ok" : "hi_ok";
    const r = await pool.query(
      `INSERT INTO messenger_verified (lo, hi, ${mine}, created_at) VALUES ($1,$2,TRUE,$3)
       ON CONFLICT (lo, hi) DO UPDATE SET ${mine}=TRUE RETURNING lo_ok, hi_ok`, [lo, hi, Date.now()]);
    res.json({ success: true, both: !!(r.rows[0].lo_ok && r.rows[0].hi_ok) });
  } catch (e) {
    console.error("POST /api/messenger/verify:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── @Handle ────────────────────────────────────────────────────────────────
// Voraussetzung: MSGR_HANDLE_MIN gegenseitig EinStern-Freunde (Standard 3). Reservierte Namen
// gehören niemandem, außer sie stehen in MSGR_HANDLE_OWNERS ("dragonschain=abcdef,spotme=ghjkmn").
const MSGR_HANDLE_MIN = Math.max(0, parseInt(process.env.MSGR_HANDLE_MIN || "3", 10) || 0);
const MSGR_HANDLE_RESERVED = new Set(["add", "neu", "info", "h", "ref", "spotme", "admin", "administrator", "support", "messenger",
  "chat", "caching", "help", "hilfe", "mod", "moderator", "team", "official", "offiziell", "www", "api", "landing", "index", "root",
  "system", "dragonschain", "snailstones", "datenschutz", "impressum"]);
function msgrHandleOwner(key) {
  for (const pair of String(process.env.MSGR_HANDLE_OWNERS || "").split(",")) {
    const [n, c] = pair.split("=").map((x) => (x || "").trim());
    if (n && c && n.toLowerCase() === key) return normCode(c);
  }
  return undefined;
}
const MSGR_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/; // auch nur Zahlen (ICQ-Nummern-Hommage)
const msgrResolveHits = new Map();
setInterval(() => msgrResolveHits.clear(), 60000).unref();
async function msgrVerifiedCount(code) {
  const r = await pool.query("SELECT COUNT(*)::int AS n FROM messenger_verified WHERE (lo=$1 OR hi=$1) AND lo_ok AND hi_ok", [code]);
  return r.rows[0].n;
}

// Handle auflösen (öffentlich, nur Handle → ID + Name; bremst Durchprobieren)
app.get("/api/messenger/handle/:name", async (req, res) => {
  const ip = clientIpFor(req);
  const n = (msgrResolveHits.get(ip) || 0) + 1;
  msgrResolveHits.set(ip, n);
  if (n > 60) return res.status(429).json({ error: "Zu viele Anfragen" });
  const name = String(req.params.name || "").replace(/^@/, "");
  if (!MSGR_HANDLE_RE.test(name)) return res.status(404).json({ error: "Handle nicht gefunden" });
  try {
    const r = await pool.query(
      "SELECT h.code, h.display, p.name FROM messenger_handles h JOIN profiles p ON p.code=h.code WHERE h.handle=$1", [name.toLowerCase()]);
    if (!r.rows.length) return res.status(404).json({ error: "Handle nicht gefunden" });
    res.json({ code: r.rows[0].code, handle: r.rows[0].display, name: decrypt(r.rows[0].name) });
  } catch (e) {
    console.error("GET /api/messenger/handle:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Suno-Kurzlink (suno.com/s/<code>) → Song-ID. Nur diese eine feste Adresse wird abgerufen (kein freies Weiterleiten),
// Ergebnis steht danach im Speicher. So müssen Nutzer nie den langen /song/-Link suchen.
const SUNO_CODE_RE = /^[A-Za-z0-9]{6,32}$/;
const SUNO_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const sunoCache = new Map(), sunoHits = new Map();
setInterval(() => sunoHits.clear(), 60000).unref();
app.get("/api/messenger/suno/:code", async (req, res) => {
  const ip = clientIpFor(req);
  const n = (sunoHits.get(ip) || 0) + 1;
  sunoHits.set(ip, n);
  if (n > 30) return res.status(429).json({ error: "Zu viele Anfragen" });
  const code = String(req.params.code || "");
  if (!SUNO_CODE_RE.test(code)) return res.status(400).json({ error: "ungültiger Kurzlink" });
  if (sunoCache.has(code)) return res.json({ id: sunoCache.get(code) });
  try {
    const r = await fetch("https://suno.com/s/" + code, { redirect: "follow", signal: AbortSignal.timeout(7000), headers: { "User-Agent": "Mozilla/5.0 (compatible; EinStern-LinkCheck)", Accept: "text/html" } });
    let m = String(r.url || "").match(/suno\.com\/song\/([0-9a-f-]{36})/i);
    if (!m) {
      const html = (await r.text()).slice(0, 200000);
      m = html.match(/suno\.com\/song\/([0-9a-f-]{36})/i) || html.match(SUNO_UUID_RE);
    }
    const id = m && (m[1] || m[0]) && SUNO_UUID_RE.test(m[1] || m[0]) ? String(m[1] || m[0]).toLowerCase() : "";
    if (!id) return res.status(404).json({ error: "Keine Song-ID gefunden" });
    if (sunoCache.size > 500) sunoCache.clear();
    sunoCache.set(code, id);
    res.json({ id });
  } catch (e) {
    res.status(502).json({ error: "Suno nicht erreichbar" });
  }
});

// Handle beanspruchen / ändern
app.post("/api/messenger/handle", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  const raw = String(req.body?.handle || "").trim().replace(/^@/, "");
  if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
  if (!MSGR_HANDLE_RE.test(raw)) return res.status(400).json({ code: "format", error: "3–20 Zeichen: Buchstaben, Zahlen und _" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    const key = raw.toLowerCase();
    const owner = msgrHandleOwner(key);
    if (MSGR_HANDLE_RESERVED.has(key) && owner !== code) return res.status(409).json({ code: "reserved", error: "Dieser Name ist reserviert" });
    const count = await msgrVerifiedCount(code);
    if (owner !== code && count < MSGR_HANDLE_MIN) {
      return res.status(403).json({ code: "need_verified", count, min: MSGR_HANDLE_MIN, error: `Dafür brauchst du ${MSGR_HANDLE_MIN} EinStern-Freunde` });
    }
    const mine = await pool.query("SELECT handle, updated_at FROM messenger_handles WHERE code=$1", [code]);
    if (mine.rows.length && mine.rows[0].handle !== key && Date.now() - Number(mine.rows[0].updated_at) < 3600 * 1000) {
      return res.status(429).json({ code: "often", error: "Du kannst den Handle höchstens einmal pro Stunde ändern" });
    }
    // verwaiste Handles (Profil gelöscht/aufgeräumt) werden frei
    await pool.query("DELETE FROM messenger_handles WHERE handle=$1 AND code NOT IN (SELECT code FROM profiles)", [key]);
    const taken = await pool.query("SELECT code FROM messenger_handles WHERE handle=$1", [key]);
    if (taken.rows.length && taken.rows[0].code !== code) return res.status(409).json({ code: "taken", error: "Dieser Handle ist schon vergeben" });
    await pool.query(
      `INSERT INTO messenger_handles (handle, code, display, updated_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (code) DO UPDATE SET handle=EXCLUDED.handle, display=EXCLUDED.display, updated_at=EXCLUDED.updated_at`,
      [key, code, raw, Date.now()]);
    res.json({ success: true, handle: raw });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ code: "taken", error: "Dieser Handle ist schon vergeben" });
    console.error("POST /api/messenger/handle:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Handle freigeben
app.delete("/api/messenger/handle", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    await pool.query("DELETE FROM messenger_handles WHERE code=$1", [code]);
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/messenger/handle:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Öffentlich per Link empfehlbar an/aus + Empfehlungstext (braucht einen @Handle; Text max. 300 Zeichen)
app.post("/api/messenger/pubrec", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    if (!req.body?.on) { await pool.query("DELETE FROM messenger_pubrec WHERE code=$1", [code]); return res.json({ success: true, pub: false, text: "" }); }
    const h = await pool.query("SELECT 1 FROM messenger_handles WHERE code=$1", [code]);
    if (!h.rows.length) return res.status(400).json({ error: "Dafür brauchst du einen @Handle", code: "nohandle" });
    const text = String(req.body?.text || "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
    await pool.query("INSERT INTO messenger_pubrec (code, text, created_at) VALUES ($1,$2,$3) ON CONFLICT (code) DO UPDATE SET text=EXCLUDED.text", [code, text, Date.now()]);
    res.json({ success: true, pub: true, text });
  } catch (e) {
    console.error("POST /api/messenger/pubrec:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Empfehlbar an/aus (Einwilligung: nur dann darf mich ein EinStern-Freund weiterempfehlen)
app.post("/api/messenger/rec", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    if (req.body?.on) await pool.query("INSERT INTO messenger_rec (code, created_at) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING", [code, Date.now()]);
    else await pool.query("DELETE FROM messenger_rec WHERE code=$1", [code]);
    res.json({ success: true, rec: !!req.body?.on });
  } catch (e) {
    console.error("POST /api/messenger/rec:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// "Zuletzt online" an/aus (gegenseitig: wer es ausschaltet, sieht auch nichts)
app.post("/api/messenger/seen", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    if (req.body?.on) {
      const now = Date.now();
      await pool.query("INSERT INTO messenger_seen (code, last_ms) VALUES ($1,$2) ON CONFLICT (code) DO UPDATE SET last_ms=$2", [code, now]);
      msgrSeenTouched.set(code, now);
    } else await pool.query("DELETE FROM messenger_seen WHERE code=$1", [code]);
    res.json({ success: true, seen: !!req.body?.on });
  } catch (e) {
    console.error("POST /api/messenger/seen:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Bilder über den Server (Ende-zu-Ende verschlüsselt, nur zwischen EinStern-Freunden) ─────────
const MSGR_IMG_MAX = 450000;          // Bytes pro Bild (verschlüsselt)
const MSGR_IMG_DAY = 40;              // Bilder pro Absender und 24 h
const MSGR_IMG_PEND_PAIR = 10;        // unabgeholte Bilder von einem Absender an einen Empfänger
const MSGR_IMG_PEND_TOTAL = 30;       // unabgeholte Bilder insgesamt pro Empfänger
const MSGR_IMG_BYTES_TOTAL = 8 * 1024 * 1024;
async function msgrAuthHdr(req, res) {
  const code = normCode(req.headers["x-spotme-code"]);
  const token = String(req.headers["x-spotme-token"] || "");
  if (!isMsgCode(code) || !token) { res.status(400).json({ error: "Code und Token erforderlich" }); return null; }
  if (!(await authCheck(code, token))) { res.status(403).json({ error: "Ungültiger Token" }); return null; }
  return code;
}
async function msgrBothVerified(a, b) {
  const lo = a < b ? a : b, hi = a < b ? b : a;
  const r = await pool.query("SELECT 1 FROM messenger_verified WHERE lo=$1 AND hi=$2 AND lo_ok AND hi_ok", [lo, hi]);
  return r.rows.length > 0;
}
// Eigenen öffentlichen Schlüssel hinterlegen (nur der öffentliche Teil)
app.post("/api/messenger/pubkey", async (req, res) => {
  try {
    const code = await msgrAuthHdr(req, res); if (!code) return;
    const pub = req.body && typeof req.body.pub === "string" ? req.body.pub : "";
    let j; try { j = JSON.parse(pub); } catch { j = null; }
    if (!j || j.kty !== "EC" || j.crv !== "P-256" || typeof j.x !== "string" || typeof j.y !== "string" || pub.length > 400 || j.d) {
      return res.status(400).json({ error: "Ungültiger Schlüssel" });
    }
    const clean = JSON.stringify({ kty: "EC", crv: "P-256", x: j.x, y: j.y });
    await pool.query(
      "INSERT INTO messenger_pubkeys (code, pub, at, e2e) VALUES ($1,$2,$3,$4) ON CONFLICT (code) DO UPDATE SET pub=$2, at=$3, e2e=$4",
      [code, clean, Date.now(), Number(req.body && req.body.e2e) >= 1 ? 1 : 0],
    );
    res.json({ ok: true });
  } catch (e) { console.error("POST pubkey:", e.message); if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" }); }
});
// Öffentlichen Schlüssel eines EinStern-Freunds holen
app.get("/api/messenger/pubkey/:partner", async (req, res) => {
  try {
    const code = await msgrAuthHdr(req, res); if (!code) return;
    const partner = normCode(req.params.partner);
    // Öffentliche Schlüssel sind öffentlich: für Text-Ende-zu-Ende braucht jeder Kontakt den Schlüssel, nicht nur Verifizierte.
    if (!isMsgCode(partner)) return res.status(403).json({ error: "Nur für Messenger-Kontakte" });
    const hit = (globalThis.__pkHits = globalThis.__pkHits || new Map()), now = Date.now(), h = hit.get(code) || { t: now, n: 0 };
    if (now - h.t > 60000) { h.t = now; h.n = 0; } h.n++; hit.set(code, h);
    if (h.n > 120) return res.status(429).json({ error: "Zu viele Anfragen" });
    if (hit.size > 5000) for (const [k, v] of hit) if (now - v.t > 60000) hit.delete(k);
    const r = await pool.query("SELECT pub, e2e FROM messenger_pubkeys WHERE code=$1", [partner]);
    if (!r.rows.length) return res.status(404).json({ error: "Kontakt hat noch keinen Schlüssel" });
    res.json({ pub: r.rows[0].pub, e2e: r.rows[0].e2e || 0 });
  } catch (e) { console.error("GET pubkey:", e.message); if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" }); }
});
// Easter-Egg-Rang melden: {n: 0..7, show: bool}. show=false löscht den Eintrag (Rang unsichtbar). Nur die Zahl, nichts weiter.
app.post("/api/messenger/eggs", async (req, res) => {
  try {
    const code = await msgrAuthHdr(req, res); if (!code) return;
    const n = Math.max(0, Math.min(7, parseInt(req.body?.n, 10) || 0));
    if (!req.body?.show || n < 1) { await pool.query("DELETE FROM messenger_eggs WHERE code=$1", [code]); return res.json({ ok: true, shown: false }); }
    await pool.query("INSERT INTO messenger_eggs (code, n, at) VALUES ($1,$2,$3) ON CONFLICT (code) DO UPDATE SET n=$2, at=$3", [code, n, Date.now()]);
    res.json({ ok: true, shown: true, n });
  } catch (e) { console.error("POST eggs:", e.message); if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" }); }
});
// ── Stimmungs-Smiley (statt Buchstabe im Profilbild): feste Auswahl, keine freien Eingaben → keine Moderation nötig ──
const MSGR_MOODS = ["😀","😉","🤔","🤫","😴","🥳","😢","😡","😎","🥰","🤯","😇","🤗","😬","🙃","🤒"];
const MSGR_MOOD_COLS = ["gold","blau","gruen","rosa","lila","rot","tuerkis","grau"];
// Setzen: {em, col, hours: 24 | 0 (dauerhaft)}; em leer = entfernen
app.post("/api/messenger/mood", async (req, res) => {
  try {
    const code = await msgrAuthHdr(req, res); if (!code) return;
    const em = String(req.body?.em || "");
    if (!em) { await pool.query("DELETE FROM messenger_mood WHERE code=$1", [code]); return res.json({ ok: true, set: false }); }
    const col = String(req.body?.col || "gold");
    if (!MSGR_MOODS.includes(em) || !MSGR_MOOD_COLS.includes(col)) return res.status(400).json({ error: "ungültige Stimmung" });
    const hours = Number(req.body?.hours) === 24 ? 24 : 0;
    const until = hours ? Date.now() + hours * 3600e3 : null;
    await pool.query("INSERT INTO messenger_mood (code, em, col, until_ms) VALUES ($1,$2,$3,$4) ON CONFLICT (code) DO UPDATE SET em=$2, col=$3, until_ms=$4", [code, em, col, until]);
    res.json({ ok: true, set: true, until });
  } catch (e) { console.error("POST mood:", e.message); if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" }); }
});
// Stimmungen mehrerer Kontakte auf einmal: nur für Kontakte, mit denen man schon schreibt (gemeinsames Paar), nie für Fremde
app.get("/api/messenger/moods", async (req, res) => {
  try {
    const code = await msgrAuthHdr(req, res); if (!code) return;
    const list = String(req.query.codes || "").split(",").map(normCode).filter(isMsgCode).filter(c => c !== code).slice(0, 80);
    if (!list.length) return res.json({});
    const now = Date.now();
    const q = await pool.query(
      `SELECT m.code, m.em, m.col, m.until_ms FROM messenger_mood m
       WHERE m.code = ANY($1) AND (m.until_ms IS NULL OR m.until_ms > $2)
         AND EXISTS (SELECT 1 FROM messenger_pairs p WHERE p.lo=LEAST(m.code,$3) AND p.hi=GREATEST(m.code,$3) AND p.answered)`,
      [list, now, code]);
    const out = {};
    for (const r of q.rows) out[r.code] = { em: r.em, col: r.col };
    pool.query("DELETE FROM messenger_mood WHERE until_ms IS NOT NULL AND until_ms <= $1", [now]).catch(() => {});
    res.json(out);
  } catch (e) { console.error("GET moods:", e.message); if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" }); }
});
// Verschlüsseltes Bild hochladen → id; der Chat verweist danach per Nachricht "🖼IMG|id|ts" darauf
app.post("/api/messenger/image/:recipient", express.raw({ type: "application/octet-stream", limit: "480kb" }), async (req, res) => {
  try {
    const code = await msgrAuthHdr(req, res); if (!code) return;
    const rcpt = normCode(req.params.recipient);
    const buf = req.body;
    if (!isMsgCode(rcpt) || rcpt === code) return res.status(400).json({ error: "Empfänger ungültig" });
    if (!Buffer.isBuffer(buf) || buf.length < 29) return res.status(400).json({ error: "Kein Bild" });
    if (buf.length > MSGR_IMG_MAX) return res.status(413).json({ error: "Bild zu groß", code: "size" });
    if (!(await msgrBothVerified(code, rcpt))) return res.status(403).json({ error: "Bilder gehen nur an EinStern-Freunde", code: "unverified" });
    const exists = await pool.query("SELECT 1 FROM profiles WHERE code=$1 AND spot='messenger'", [rcpt]);
    if (!exists.rows.length) return res.status(404).json({ error: "Empfänger nicht gefunden", code: "gone" });
    const now = Date.now();
    const q = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM messenger_img_log WHERE sender=$1 AND at > $3)::int AS day,
         COUNT(*) FILTER (WHERE sender=$1 AND recipient=$2)::int AS pair,
         COUNT(*) FILTER (WHERE recipient=$2)::int AS total,
         COALESCE(SUM(size) FILTER (WHERE recipient=$2), 0)::bigint AS bytes
       FROM messenger_images WHERE sender=$1 OR recipient=$2`,
      [code, rcpt, now - 86400000],
    );
    const L = q.rows[0];
    if (L.day >= MSGR_IMG_DAY) return res.status(429).json({ error: "Tageslimit für Bilder erreicht", code: "daily" });
    if (L.pair >= MSGR_IMG_PEND_PAIR || L.total >= MSGR_IMG_PEND_TOTAL || Number(L.bytes) + buf.length > MSGR_IMG_BYTES_TOTAL) {
      return res.status(429).json({ error: "Dein Kontakt hat noch zu viele ungeöffnete Bilder", code: "pending" });
    }
    const id = crypto.randomBytes(16).toString("hex");
    await pool.query(
      "INSERT INTO messenger_images (id, sender, recipient, blob, size, created_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [id, code, rcpt, buf, buf.length, now],
    );
    await pool.query("INSERT INTO messenger_img_log (sender, at) VALUES ($1,$2)", [code, now]); // zählt auch nach dem Abholen/Löschen
    res.json({ id });
  } catch (e) { console.error("POST image:", e.message); if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" }); }
});
// Bild abholen (nur der Empfänger)
app.get("/api/messenger/image/:id", async (req, res) => {
  try {
    const code = await msgrAuthHdr(req, res); if (!code) return;
    const id = String(req.params.id || "");
    if (!/^[a-f0-9]{32}$/.test(id)) return res.status(400).json({ error: "id ungültig" });
    const r = await pool.query("SELECT blob FROM messenger_images WHERE id=$1 AND recipient=$2", [id, code]);
    if (!r.rows.length) return res.status(404).json({ error: "Bild nicht mehr vorhanden" });
    res.set("Content-Type", "application/octet-stream").set("Cache-Control", "no-store").send(r.rows[0].blob);
  } catch (e) { console.error("GET image:", e.message); if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" }); }
});
// Nach dem sicheren Speichern auf dem Gerät: vom Server löschen (Empfänger oder Absender)
app.delete("/api/messenger/image/:id", async (req, res) => {
  try {
    const code = await msgrAuthHdr(req, res); if (!code) return;
    const id = String(req.params.id || "");
    if (!/^[a-f0-9]{32}$/.test(id)) return res.status(400).json({ error: "id ungültig" });
    await pool.query("DELETE FROM messenger_images WHERE id=$1 AND (recipient=$2 OR sender=$2)", [id, code]);
    res.json({ ok: true });
  } catch (e) { console.error("DELETE image:", e.message); if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" }); }
});

// Welche meiner Kontakte haben ihr Konto gelöscht? Nur für Codes, die ich selbst schicke – es gibt keine Suche über fremde IDs.
app.post("/api/messenger/gone", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  const list = Array.isArray(req.body?.codes) ? req.body.codes.map(normCode).filter(isMsgCode).slice(0, 200) : [];
  if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    let gone = [];
    if (list.length) {
      const r = await pool.query("SELECT code FROM messenger_gone WHERE code = ANY($1::text[])", [list]);
      gone = r.rows.map((x) => x.code);
    }
    pool.query("DELETE FROM messenger_gone WHERE at < $1", [Date.now() - 365 * 86400000]).catch(() => {});
    res.json({ gone });
  } catch (e) {
    console.error("POST /api/messenger/gone:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Geräte-Abgleich: meldet, ob diese ID noch auf einem anderen Gerät/einer anderen App aktiv ist,
// bzw. ob DIESES Gerät inzwischen ersetzt wurde. claim=true → dieses Gerät übernimmt, alle anderen gelten als ersetzt.
app.post("/api/messenger/device", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  const dev = String(req.body?.dev || "");
  if (!isMsgCode(code) || !token || !/^[a-z0-9]{12,40}$/.test(dev)) return res.status(400).json({ error: "code, token und dev erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    const now = Date.now();
    const cur = await pool.query("SELECT replaced FROM messenger_devices WHERE code=$1 AND dev=$2", [code, dev]);
    const claim = req.body?.claim === true;
    if (cur.rows.length && cur.rows[0].replaced && !claim) {
      return res.json({ replaced: true, others: 0 }); // ersetzt: last_ms bleibt alt, damit es nicht als aktiv zählt
    }
    await pool.query(
      `INSERT INTO messenger_devices (code, dev, last_ms, replaced) VALUES ($1,$2,$3,FALSE)
       ON CONFLICT (code, dev) DO UPDATE SET last_ms=$3, replaced=FALSE`,
      [code, dev, now],
    );
    if (claim) await pool.query("UPDATE messenger_devices SET replaced=TRUE WHERE code=$1 AND dev<>$2", [code, dev]);
    const o = await pool.query(
      "SELECT COUNT(*) AS n FROM messenger_devices WHERE code=$1 AND dev<>$2 AND replaced=FALSE AND last_ms > $3",
      [code, dev, now - 3 * 86400000],
    );
    pool.query("DELETE FROM messenger_devices WHERE last_ms < $1", [now - 30 * 86400000]).catch(() => {});
    res.json({ replaced: false, others: Number(o.rows[0].n) });
  } catch (e) {
    console.error("POST /api/messenger/device:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Lesesterne ⭐ an/aus (gegenseitig: wer es ausschaltet, sieht und zeigt nichts)
app.post("/api/messenger/rd", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    if (req.body?.on) {
      await pool.query("INSERT INTO messenger_rd (code, created_at) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING", [code, Date.now()]);
    } else {
      await pool.query("DELETE FROM messenger_rd WHERE code=$1", [code]);
      await pool.query("DELETE FROM messenger_reads WHERE reader=$1", [code]);
    }
    res.json({ success: true, rd: !!req.body?.on });
  } catch (e) {
    console.error("POST /api/messenger/rd:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Leser meldet: diese Nachrichten (Zeitmarken) von <partner> habe ich gelesen. Nur wenn beide Lesesterne an haben.
app.post("/api/messenger/read", async (req, res) => {
  const code = normCode(req.body?.code);
  const partner = normCode(req.body?.partner);
  const token = String(req.body?.token || "");
  const ts = Array.isArray(req.body?.ts) ? req.body.ts.map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(0, 100) : [];
  if (!isMsgCode(code) || !isMsgCode(partner) || !token || code === partner) return res.status(400).json({ error: "ungültig" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    const q = await pool.query(
      "SELECT (SELECT 1 FROM messenger_rd WHERE code=$1) AS me, (SELECT 1 FROM messenger_rd WHERE code=$2) AS pl", [code, partner]);
    const r = q.rows[0] || {};
    if (!r.me || !r.pl) return res.json({ on: false });
    const now = Date.now();
    for (const t of ts) {
      await pool.query("INSERT INTO messenger_reads (sender, reader, ts, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [partner, code, t, now]);
    }
    pool.query("DELETE FROM messenger_reads WHERE created_at < $1", [now - 30 * 86400e3]).catch(() => {});
    res.json({ on: true, n: ts.length });
  } catch (e) {
    console.error("POST /api/messenger/read:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Absender fragt: welche meiner Nachrichten hat <partner> gelesen? (ab Zeitmarke "since")
app.get("/api/messenger/reads/:partner", async (req, res) => {
  const code = normCode(req.query.code);
  const partner = normCode(req.params.partner);
  const token = String(req.query.token || req.headers["x-spotme-token"] || "");
  const since = Math.max(0, Number(req.query.since) || 0);
  if (!isMsgCode(code) || !isMsgCode(partner) || !token || code === partner) return res.status(400).json({ error: "ungültig" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    const q = await pool.query(
      "SELECT (SELECT 1 FROM messenger_rd WHERE code=$1) AS me, (SELECT 1 FROM messenger_rd WHERE code=$2) AS pl", [code, partner]);
    const r = q.rows[0] || {};
    if (!r.me || !r.pl) return res.json({ on: false, ts: [] });
    const { rows } = await pool.query(
      "SELECT ts FROM messenger_reads WHERE sender=$1 AND reader=$2 AND ts>=$3 ORDER BY ts LIMIT 500", [code, partner, since]);
    res.json({ on: true, ts: rows.map((x) => Number(x.ts)) });
  } catch (e) {
    console.error("GET /api/messenger/reads:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Grobes "zuletzt online" des Chatpartners: nur wenn BEIDE es eingeschaltet haben und die zwei schon miteinander schreiben.
// Antwort nur als Stufe (today < 24 h, week < 7 Tage, older) – nie eine Uhrzeit.
app.get("/api/messenger/seen/:partner", async (req, res) => {
  const code = normCode(req.query.code);
  const partner = normCode(req.params.partner);
  const token = String(req.query.token || req.headers["x-spotme-token"] || "");
  if (!isMsgCode(code) || !isMsgCode(partner) || !token || code === partner) return res.status(400).json({ error: "ungültig" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    const lo = code < partner ? code : partner, hi = code < partner ? partner : code;
    const q = await pool.query(
      `SELECT (SELECT 1 FROM messenger_seen WHERE code=$1) AS me,
              (SELECT last_ms FROM messenger_seen WHERE code=$2) AS pl,
              (SELECT 1 FROM messenger_pairs WHERE lo=$3 AND hi=$4) AS pr`, [code, partner, lo, hi]);
    const r = q.rows[0] || {};
    if (!r.me || r.pl == null || !r.pr) return res.json({ on: false });
    const age = Date.now() - Number(r.pl);
    res.json({ on: true, bucket: age < 24 * 3600e3 ? "today" : age < 7 * 24 * 3600e3 ? "week" : "older" });
  } catch (e) {
    console.error("GET /api/messenger/seen:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Anzahl gegenseitig EinStern-Freunde + eigener Handle (für das Profil)
app.get("/api/messenger/verified/:code", async (req, res) => {
  const code = normCode(req.params.code);
  const token = String(req.query.token || req.headers["x-spotme-token"] || "");
  if (!isMsgCode(code) || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    const count = await msgrVerifiedCount(code);
    const h = await pool.query("SELECT display FROM messenger_handles WHERE code=$1", [code]);
    const rc = await pool.query("SELECT 1 FROM messenger_rec WHERE code=$1", [code]);
    const sn = await pool.query("SELECT 1 FROM messenger_seen WHERE code=$1", [code]);
    const rdq = await pool.query("SELECT 1 FROM messenger_rd WHERE code=$1", [code]);
    const pr = await pool.query("SELECT text FROM messenger_pubrec WHERE code=$1", [code]);
    res.json({ count, min: MSGR_HANDLE_MIN, handle: h.rows[0]?.display || null, rec: rc.rows.length > 0, seen: sn.rows.length > 0, rd: rdq.rows.length > 0, pub: pr.rows.length > 0, pubtext: pr.rows[0]?.text || "" });
  } catch (e) {
    console.error("GET /api/messenger/verified:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Messenger-Profil automatisch anlegen: nur Name (echt oder Fantasie), kein GPS, kein Ort.
app.post("/api/messenger/register", async (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: "Name erforderlich" });
  if (!msgrRegAllowed(clientIpFor(req))) {
    return res.status(429).json({ error: "Zu viele neue Profile von diesem Netzwerk – bitte später erneut versuchen" });
  }
  try {
    let code = null;
    for (let i = 0; i < 30; i++) {
      const candidate = generateMessengerCode();
      const exists = await pool.query("SELECT 1 FROM profiles WHERE code = $1 LIMIT 1", [candidate]);
      if (!exists.rows.length) { code = candidate; break; }
    }
    if (!code) return res.status(503).json({ error: "Kein freier Code verfügbar, bitte erneut versuchen" });
    const token = crypto.randomBytes(24).toString("hex");
    const now = Date.now();
    await pool.query(
      `INSERT INTO profiles (code, spot, name, region, token, updated_at, visible_until, last_visit)
       VALUES ($1, 'messenger', $2, '', $3, $4, 0, $4)`,
      [code, encrypt(name), token, now],
    );
    pool.query("DELETE FROM messenger_gone WHERE code=$1", [code]).catch(() => {});
    res.json({ code, token, name });
  } catch (e) {
    console.error("POST /api/messenger/register:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Name ändern (die interne ID bleibt gleich)
app.post("/api/messenger/rename", async (req, res) => {
  const code = normCode(req.body?.code);
  const token = String(req.body?.token || "");
  const name = String(req.body?.name || "").trim().slice(0, 40);
  if (!isMsgCode(code) || !token || !name) return res.status(400).json({ error: "code, token und name erforderlich" });
  try {
    if (!(await authCheck(code, token))) return res.status(403).json({ error: "Ungültiger Token" });
    await pool.query("UPDATE profiles SET name = $1, updated_at = $2 WHERE code = $3 AND spot = 'messenger'", [encrypt(name), Date.now(), code]);
    res.json({ success: true, name });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.post("/api/auth/verify", async (req, res) => {
  const { code, token } = req.body;
  if (!code || !token) {
    return res.status(400).json({ error: "code und token erforderlich" });
  }
  try {
    const { rows } = await pool.query(
      `SELECT code, name, age, region, province, city,
              orientation, role, trans, crossdresser,
              looking_for AS "lookingFor",
              category, bio,
              wish_tags, offer_tags,
              updated_at AS ts, visible_until, token
       FROM profiles WHERE code = $1 AND spot IN ('caching','messenger')`,
      [code],
    );
    if (!rows.length || rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Code oder Token" });
    }
    const profile = decryptProfile(rows[0]);
    delete profile.token;
    res.json(profile);
  } catch (e) {
    console.error("POST /api/auth/verify:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// AVATAR UPLOAD / ABRUF / LÖSCHEN
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/avatar", async (req, res) => {
  const { code, token, avatar, spot = "caching" } = req.body;

  if (!code || !token || !avatar) {
    return res
      .status(400)
      .json({ error: "code, token und avatar (Base64) erforderlich" });
  }

  try {
    // Token über alle Spots dieses Codes prüfen
    const auth = await pool.query(
      "SELECT token, spot FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    const tokenValid = auth.rows.some((r) => r.token === token);
    if (!auth.rows.length || !tokenValid) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
  } catch (e) {
    return res.status(500).json({ error: "Token-Prüfung fehlgeschlagen" });
  }

  if (avatar.length > 1_400_000) {
    return res.status(413).json({ error: "Bild zu groß (max. 1 MB)" });
  }

  if (!avatar.startsWith("data:image/")) {
    return res
      .status(400)
      .json({ error: "Nur Base64-Bilder erlaubt (data:image/...)" });
  }

  const mimeMatch = avatar.match(/^data:(image\/[a-z+]+);base64,/);
  if (!mimeMatch) {
    return res.status(400).json({ error: "Ungültiges Base64-Format" });
  }

  const mimeType = mimeMatch[1];
  const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  if (!allowed.includes(mimeType)) {
    return res.status(400).json({ error: `Nur ${allowed.join(", ")} erlaubt` });
  }

  try {
    // Auf allen Spots dieses Codes updaten
    await pool.query(
      "UPDATE profiles SET avatar = $1, avatar_status = $2, updated_at = $3 WHERE code = $4 AND spot = $5",
      [avatar, "pending", Date.now(), code, spot],
    );
    console.log(
      `🖼️ Avatar hochgeladen (pending): ${code} (${spot}) – ${(avatar.length / 1024).toFixed(0)} KB`,
    );
    res.json({
      success: true,
      mimeType,
      status: "pending",
      message: "Avatar wird geprüft und bald freigegeben",
    });
  } catch (e) {
    console.error("POST /api/avatar:", e.message);
    res.status(500).json({ error: "Fehler beim Speichern" });
  }
});

app.get("/api/avatar/:code", async (req, res) => {
  const { code } = req.params;
  const spot = req.query.spot || "gay";

  try {
    const { rows } = await pool.query(
      "SELECT avatar, avatar_status FROM profiles WHERE code = $1 AND spot = $2 AND avatar IS NOT NULL",
      [code, spot],
    );

    if (!rows.length || !rows[0].avatar) {
      return res.status(404).json({ error: "Kein Avatar" });
    }

    if (rows[0].avatar_status !== "approved") {
      return res.status(404).json({
        error: "Avatar noch nicht freigegeben",
        status: rows[0].avatar_status || "pending",
      });
    }

    res.set("Cache-Control", "public, max-age=3600");
    res.json({ avatar: rows[0].avatar });
  } catch (e) {
    console.error("GET /api/avatar:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.delete("/api/avatar/:code", async (req, res) => {
  const { code } = req.params;
  const token = req.body?.token || req.headers["x-spotme-token"];
  const spot = req.body?.spot || "caching";

  if (!token) {
    return res.status(401).json({ error: "Token fehlt" });
  }

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    const tokenValid = auth.rows.some((r) => r.token === token);
    if (!auth.rows.length || !tokenValid) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }

    await pool.query(
      "UPDATE profiles SET avatar = NULL, avatar_status = NULL, updated_at = $1 WHERE code = $2 AND spot = $3",
      [Date.now(), code, spot],
    );
    console.log(`🗑️ Avatar gelöscht: ${code} (${spot})`);
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/avatar:", e.message);
    res.status(500).json({ error: "Fehler beim Löschen" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// LIVE-STANDORT (RAM, 2-Min TTL)
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/location", (req, res) => {
  const { code, lat, lng, spot = "gay" } = req.body;
  if (!code || lat == null || lng == null) {
    return res.status(400).json({ error: "Fehlende Felder" });
  }
  locationCache.set(code + ":" + spot, { lat, lng, ts: Date.now() });
  res.json({ success: true });
});

app.get("/api/location/:code", (req, res) => {
  const { code } = req.params;
  const spot = req.query.spot || "gay";
  const data = locationCache.get(code + ":" + spot);
  if (!data || Date.now() - data.ts > 120000) {
    return res.status(404).json({ error: "Standort nicht verfügbar" });
  }
  res.json({ lat: data.lat, lng: data.lng });
});

// ══════════════════════════════════════════════════════════════════════════════
// HEARTBEAT & ONLINE-STATUS
// ══════════════════════════════════════════════════════════════════════════════

// ── Gast-Profile: nach 7 Tagen ohne jede Aktivität löschen ("Leichen" vermeiden) ──
// Gast = Profil, das über den Schnell-Einstieg angelegt wurde und nie als Vollprofil gespeichert wurde.
// Aktivität = erneuter Besuch (last_visit), eigener Spot, Favorit, Einladung oder Chat-Nachricht.
// Sobald etwas davon existiert, gilt wieder die normale 30-Tage-Regel.
const GUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
async function cleanupGuestProfiles(now) {
  const cutoff = (now || Date.now()) - GUEST_TTL_MS;
  const r = await pool.query(
    `DELETE FROM profiles p
      WHERE p.guest = TRUE
        AND p.updated_at < $1
        AND COALESCE(p.last_visit, 0) < $1
        AND NOT EXISTS (SELECT 1 FROM user_spots u WHERE u.code = p.code)
        AND NOT EXISTS (SELECT 1 FROM spot_favorites f WHERE f.code = p.code)
        AND NOT EXISTS (SELECT 1 FROM spot_cache_invites i WHERE i.from_code = p.code OR i.to_code = p.code)
        AND NOT EXISTS (SELECT 1 FROM offline_messages m WHERE m.sender_code = p.code)`,
    [cutoff],
  );
  return r.rowCount;
}

// ── Profile ohne Besuch seit 30 Tagen löschen ──
// Ein Besuch (last_visit), Heartbeat (last_seen) oder eine Profil-Änderung (updated_at) hält das Profil am Leben.
async function cleanupInactiveProfiles(now) {
  const cutoff = (now || Date.now()) - 30 * 24 * 60 * 60 * 1000;
  const r = await pool.query(
    `DELETE FROM profiles
      WHERE visible_until < $1
        AND GREATEST(COALESCE(last_seen, updated_at), COALESCE(last_visit, 0)) < $2`,
    [now || Date.now(), cutoff],
  );
  return r.rowCount;
}

// Besuch melden (Token nötig) – hält Gast-Profile am Leben
app.post("/api/profile/visit", async (req, res) => {
  const { code, token } = req.body || {};
  if (!code || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(String(code), String(token))))
      return res.status(403).json({ error: "Ungültiger Token" });
    await pool.query("UPDATE profiles SET last_visit = $1 WHERE code = $2", [Date.now(), String(code)]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── ALLES LÖSCHEN (Datenschutz): entfernt alle Daten zu einem Code endgültig ──
// Token nötig. Löscht Profil(e), eigene Spots (samt Einladungen/Favoriten dazu), Wochen-Spots,
// Favoriten, Einladungen, Check-ins, Push-Abos, wartende Nachrichten, Live-Spot-Folgen, Bluesky-Verbindung.
app.delete("/api/account/:code", async (req, res) => {
  const code = String(req.params.code || "");
  const token = (req.body && req.body.token) || req.headers["x-spotme-token"];
  if (!code || !token) return res.status(400).json({ error: "code und token erforderlich" });
  try {
    if (!(await authCheck(code, String(token))))
      return res.status(403).json({ error: "Ungültiger Token" });
    const client = await pool.connect();
    const removed = {};
    try {
      await client.query("BEGIN");
      const run = async (label, sql, params) => {
        await client.query("SAVEPOINT s");
        try { const r = await client.query(sql, params); removed[label] = r.rowCount; await client.query("RELEASE SAVEPOINT s"); }
        catch (e) { await client.query("ROLLBACK TO SAVEPOINT s"); removed[label] = "-"; }
      };
      await run("einladungen", "DELETE FROM spot_cache_invites WHERE from_code=$1 OR to_code=$1 OR spot_id IN (SELECT id FROM user_spots WHERE code=$1)", [code]);
      await run("favoriten_auf_eigene_spots", "DELETE FROM spot_favorites WHERE spot_id IN (SELECT id FROM user_spots WHERE code=$1)", [code]);
      await run("favoriten", "DELETE FROM spot_favorites WHERE code=$1", [code]);
      await run("checkins", "DELETE FROM spot_checkins_public WHERE code=$1 OR spot_id IN (SELECT id FROM user_spots WHERE code=$1)", [code]);
      await run("spots", "DELETE FROM user_spots WHERE code=$1", [code]);
      await run("wochenspots", "DELETE FROM weekly_spots WHERE code=$1", [code]);
      await run("push", "DELETE FROM push_subscriptions WHERE code=$1", [code]);
      await run("nachrichten", "DELETE FROM offline_messages WHERE recipient=$1 OR sender_code=$1", [code]);
      await run("messenger_stillgelegt", "DELETE FROM messenger_closed WHERE owner=$1 OR other=$1", [code]);
      await run("messenger_paare", "DELETE FROM messenger_pairs WHERE lo=$1 OR hi=$1", [code]);
      await run("messenger_besiegelt", "DELETE FROM messenger_verified WHERE lo=$1 OR hi=$1", [code]);
      await run("messenger_handle", "DELETE FROM messenger_handles WHERE code=$1", [code]);
      await run("messenger_rec", "DELETE FROM messenger_rec WHERE code=$1", [code]);
      await run("messenger_pubrec", "DELETE FROM messenger_pubrec WHERE code=$1", [code]);
      await run("messenger_seen", "DELETE FROM messenger_seen WHERE code=$1", [code]);
      await run("messenger_lesesterne", "DELETE FROM messenger_rd WHERE code=$1", [code]);
      await run("messenger_gelesen", "DELETE FROM messenger_reads WHERE sender=$1 OR reader=$1", [code]);
      await run("messenger_devices", "DELETE FROM messenger_devices WHERE code=$1", [code]);
      await run("live_folgen", "DELETE FROM live_followers WHERE follower_code=$1", [code]);
      await run("kommentare", "DELETE FROM profile_comments WHERE profile_code=$1 OR sender_code=$1", [code]);
      await run("bluesky", "DELETE FROM bluesky_accounts WHERE code=$1", [code]);
      await run("profil", "DELETE FROM profiles WHERE code=$1", [code]);
      await run("messenger_images", "DELETE FROM messenger_images WHERE sender=$1 OR recipient=$1", [normCode(code)]);
      await run("messenger_img_log", "DELETE FROM messenger_img_log WHERE sender=$1", [normCode(code)]);
      await run("messenger_pubkeys", "DELETE FROM messenger_pubkeys WHERE code=$1", [normCode(code)]);
      await run("messenger_eggs", "DELETE FROM messenger_eggs WHERE code=$1", [normCode(code)]);
      await run("messenger_mood", "DELETE FROM messenger_mood WHERE code=$1", [normCode(code)]);
      if (isMsgCode(normCode(code))) await run("messenger_gone", "INSERT INTO messenger_gone (code, at) VALUES ($1,$2) ON CONFLICT (code) DO UPDATE SET at=$2", [normCode(code), Date.now()]);
      await client.query("COMMIT");
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (_) {}
      throw e;
    } finally { client.release(); }
    for (const k of [...locationCache.keys()]) if (k.startsWith(code + ":")) locationCache.delete(k);
    for (const k of [...authCache.keys()]) if (k.startsWith(code + "\u0000")) authCache.delete(k);
    res.json({ success: true, removed });
  } catch (e) {
    console.error("DELETE /api/account:", e.message);
    res.status(500).json({ error: "Löschen fehlgeschlagen" });
  }
});

app.post("/api/heartbeat", async (req, res) => {
  const { code, spot = "gay" } = req.body;
  if (!code) return res.status(400).json({ error: "Code fehlt" });
  const now = Date.now();
  const visibleUntil = now + OFFLINE_VISIBLE_MS;
  try {
    await pool.query(
      `UPDATE profiles
       SET last_seen = $1,
           visible_until = GREATEST(visible_until, $2)
       WHERE code = $3 AND spot = $4`,
      [now, visibleUntil, code, spot],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.get("/api/online/:code", async (req, res) => {
  const { code } = req.params;
  const spot = req.query.spot || "gay";
  try {
    const { rows } = await pool.query(
      "SELECT last_seen, visible_until FROM profiles WHERE code = $1 AND spot = $2",
      [code, spot],
    );
    if (!rows.length) return res.json({ online: false, visible: false });
    const now = Date.now();
    const online =
      rows[0].last_seen && now - Number(rows[0].last_seen) < 120000;
    const visible = Number(rows[0].visible_until) > now;
    res.json({
      online: !!online,
      visible,
      lastSeen: Number(rows[0].last_seen),
    });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// VERIFIKATIONEN
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/verify", async (req, res) => {
  const { fromCode, toCode, type, spot = "gay" } = req.body;
  if (!fromCode || !toCode || !type) {
    return res.status(400).json({ error: "Felder fehlen" });
  }
  try {
    await pool.query(
      `INSERT INTO verifications (to_code, to_spot, from_code, type, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (to_code, to_spot, from_code, type) DO NOTHING`,
      [toCode, spot, fromCode, type, Date.now()],
    );
    res.json({ success: true });
  } catch (e) {
    console.error("POST /api/verify:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.get("/api/verifications/:code", async (req, res) => {
  const { code } = req.params;
  const spot = req.query.spot || "gay";
  try {
    const { rows } = await pool.query(
      `SELECT from_code AS "from", type, created_at AS ts
       FROM verifications
       WHERE to_code = $1 AND to_spot = $2
       ORDER BY created_at DESC`,
      [code, spot],
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// VERPASSTE ANRUFE
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/missed-call", async (req, res) => {
  const { recipient, callerId, callerName } = req.body;
  if (!recipient || !callerId || !callerName) {
    return res.status(400).json({ error: "Fehlende Felder" });
  }
  try {
    await pool.query(
      `INSERT INTO missed_calls (recipient, caller_id, caller_name) VALUES ($1, $2, $3)`,
      [recipient, callerId, encrypt(callerName)],
    );
    await pool.query(
      `DELETE FROM missed_calls WHERE id IN (
         SELECT id FROM missed_calls WHERE recipient = $1
         ORDER BY created_at DESC OFFSET 500
       )`,
      [recipient],
    );
    res.json({ success: true });
  } catch (e) {
    console.error("POST /api/missed-call:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.get("/api/missed-calls/:code", async (req, res) => {
  const { code } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT caller_id AS "callerId", caller_name AS "callerName",
              created_at AS timestamp
       FROM missed_calls WHERE recipient = $1
       ORDER BY created_at DESC LIMIT 50`,
      [code],
    );
    res.json(rows.map((r) => ({ ...r, callerName: decrypt(r.callerName) })));
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// OFFLINE-NACHRICHTEN (private Kurznachrichten)
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/offline-message", async (req, res) => {
  const { recipient, senderCode, senderName, message, type, source, spotType } =
    req.body;

  if (!recipient || !senderCode || !senderName || !message) {
    return res.status(400).json({ error: "Fehlende Felder" });
  }
  if (recipient === senderCode) {
    return res.status(400).json({ error: "Keine Nachricht an sich selbst" });
  }

  // 🔒 Ende-zu-Ende-Text (nur Messenger): Server sieht nur Chiffrat, kann nichts bereinigen/kürzen → unverändert durchreichen
  const isE2 = isMsgCode(sender_code) && typeof message === "string" && /^🔒E2\|[A-Za-z0-9_-]{20,2600}$/.test(message);
  const clean = isE2 ? message : sanitizeMessage(message);
  if (!clean.length) {
    return res
      .status(400)
      .json({ error: "Nachricht ist leer nach Bereinigung" });
  }

  try {
    const dialogCheck = await pool.query(
      `SELECT id FROM offline_messages 
       WHERE sender_code = $1 AND recipient = $2
       LIMIT 1`,
      [recipient, senderCode],
    );

    if (dialogCheck.rows.length === 0) {
      const rateMinutes = Math.ceil(OFFLINE_MSG_RATE_MS / 60000);
      const rateCheck = await pool.query(
        `SELECT id FROM offline_messages
         WHERE sender_code = $1 AND recipient = $2
           AND created_at > NOW() - INTERVAL '${rateMinutes} minutes'
         LIMIT 1`,
        [senderCode, recipient],
      );
      if (rateCheck.rows.length > 0) {
        return res.status(429).json({
          error: `Maximal 1 Nachricht pro ${rateMinutes > 1 ? rateMinutes + " Minuten" : "Minute"} für die erste Kontaktaufnahme`,
        });
      }
    }

    const countCheck = await pool.query(
      `SELECT COUNT(*) AS cnt FROM offline_messages WHERE recipient = $1 AND read = FALSE`,
      [recipient],
    );
    if (Number(countCheck.rows[0].cnt) >= 50) {
      return res.status(429).json({ error: "Postfach des Empfängers voll" });
    }

    await pool.query(
      `INSERT INTO offline_messages (recipient, sender_code, sender_name, message, type, source, spot_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        recipient,
        senderCode,
        encrypt(senderName.slice(0, 50)),
        encrypt(clean),
        type || null,
        source || null,
        spotType || null,
      ],
    );

    res.json({ success: true });
  } catch (e) {
    console.error("POST /api/offline-message:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.get("/api/offline-messages/:code", async (req, res) => {
  const { code } = req.params;
  const token = req.query.token || req.headers["x-spotme-token"];
  const spot = req.query.spot || "gay";

  if (!token) return res.status(401).json({ error: "Token fehlt" });

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2",
      [code, spot],
    );
    if (!auth.rows.length || auth.rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }

    const { rows } = await pool.query(
      `SELECT id, sender_code AS "senderCode", sender_name AS "senderName",
              message, type, source, spot_type AS "spotType",
              created_at AS timestamp, read
       FROM offline_messages
       WHERE recipient = $1 AND spot_type = $2
       ORDER BY created_at DESC
       LIMIT 50`,
      [code, spot],
    );
    res.json(
      rows.map((r) => ({
        ...r,
        senderName: decrypt(r.senderName),
        message: decrypt(r.message),
      })),
    );
  } catch (e) {
    console.error("GET /api/offline-messages:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// CHAT MESSENGER (SpotCaching – leichtgewichtig)
// Nutzt dieselbe offline_messages Tabelle, aber mit spot_type='caching_chat'
// Kein Token erforderlich – Sicherheit über Profil-Existenz-Check
// ══════════════════════════════════════════════════════════════════════════════

// ── Nachricht senden ─────────────────────────────────────────────────────────
// Jeder der ein Profil hat kann eine Nachricht schicken.
// Das verhindert anonymen Spam ohne einen Login zu erzwingen.
app.post("/api/message", async (req, res) => {
  const { recipient: recipientRaw, sender_code, sender_name, message, spot_type, token } =
    req.body || {};
  const clientId =
    typeof req.body?.client_id === "string" && /^[\w-]{6,64}$/.test(req.body.client_id)
      ? req.body.client_id
      : null;

  if (!recipientRaw || !sender_code || !message || !token) {
    return res.status(400).json({
      error: "recipient, sender_code, message und token sind Pflicht",
    });
  }
  if (typeof recipientRaw !== "string" || typeof sender_code !== "string" || typeof token !== "string") {
    return res.status(400).json({ error: "Ungültige Eingabe" });
  }
  const recipient = normCode(recipientRaw);
  if (sender_code === recipient) {
    return res
      .status(400)
      .json({ error: "Nachrichten an sich selbst nicht erlaubt" });
  }
  // Kanal ergibt sich aus dem Profil-Typ: Messenger-IDs (Buchstaben) ↔ Caching-Codes (Ziffern) bleiben getrennt
  if (isMsgCode(sender_code) !== isMsgCode(recipient)) {
    return res.status(404).json({ error: "Empfänger nicht gefunden" });
  }
  const chatType = isMsgCode(sender_code) ? "messenger_chat" : "caching_chat";

  const clean = sanitizeMessage(message);
  if (!clean.length) {
    return res.status(400).json({ error: "Nachricht ist leer oder ungültig" });
  }
  if (clean.trim() === MSGR_CLOSED_MARK) {
    return res.status(400).json({ error: "Nachricht ist leer oder ungültig" });
  }

  try {
    // Token muss zum sender_code passen (jedes Profil dieses Codes zählt –
    // der alte Check mit LIMIT 1 hat bei mehreren Profil-Zeilen zufällig abgelehnt)
    if (!(await authCheck(sender_code, token))) {
      return res.status(403).json({ error: "Ungültiger Absender-Token" });
    }

    // Empfänger muss existieren (sonst landen Nachrichten im Nirgendwo)
    const rc = await pool.query("SELECT 1 FROM profiles WHERE code = $1 LIMIT 1", [recipient]);
    if (!rc.rows.length) {
      return res.status(404).json({ error: "Empfänger nicht gefunden" });
    }

    // Idempotenz: gleicher client_id (Wiederholung nach verlorener Antwort) → nicht doppelt speichern
    if (clientId) {
      const dup = await pool.query(
        `SELECT id FROM offline_messages
         WHERE sender_code = $1 AND recipient = $2 AND client_id = $3 LIMIT 1`,
        [sender_code, recipient, clientId],
      );
      if (dup.rows.length) {
        return res.json({ success: true, duplicate: true, id: dup.rows[0].id, message: clean, delivered: false });
      }
    }

    // Messenger: Stilllegung + Limits für neue Kontakte (Caching bleibt unberührt)
    let pending = null;
    if (chatType === "messenger_chat") {
      const gate = await messengerGate(sender_code, recipient);
      if (!gate.ok) return res.status(gate.status).json({ error: gate.error, code: gate.code, pending: gate.pending || null });
      pending = gate.pending;
    }

    const countCheck = await pool.query(
      `SELECT COUNT(*) AS cnt FROM offline_messages
       WHERE recipient = $1 AND spot_type = $2 AND read = FALSE`,
      [recipient, chatType],
    );
    if (Number(countCheck.rows[0].cnt) >= 100) {
      return res.status(429).json({ error: "Postfach des Empfängers voll" });
    }

    const ins = await pool.query(
      `INSERT INTO offline_messages
         (recipient, sender_code, sender_name, message, spot_type, client_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        recipient,
        sender_code,
        encrypt(String(sender_name || sender_code).slice(0, 50)),
        encrypt(clean),
        chatType,
        clientId,
      ],
    );

    console.log(`💬 Chat: ${sender_code} → ${recipient}`);
    if (chatType === "messenger_chat") msgrWake(recipient);
    // Push darf die Antwort nie blockieren oder den Versand fehlschlagen lassen
    let delivered = false;
    // Empfänger hat genau diesen Chat gerade offen → kein Push (Nachricht kommt beim nächsten Abholen)
    const skipPush = chatType === "messenger_chat" && msgrIsActiveWith(recipient, sender_code);
    // Push-Bremse: bei Schnellschreibern höchstens 1 Push je Absender→Empfänger alle 30 s (Nachrichten kommen trotzdem per Abholen)
    let burstQuiet = false;
    if (chatType === "messenger_chat" && !skipPush) {
      const pm = (globalThis.__msgrPushLast = globalThis.__msgrPushLast || new Map()), pk = sender_code + ">" + recipient, pn = Date.now();
      if (pn - (pm.get(pk) || 0) < 30000) burstQuiet = true;
      else { pm.set(pk, pn); if (pm.size > 5000) for (const [k, v] of pm) if (pn - v > 30000) pm.delete(k); }
    }
    try {
      if (!skipPush && !burstQuiet) delivered = await Promise.race([
        sendPushToCode(
          recipient,
          "💬 Neue Nachricht",
          isE2
            ? `${String(sender_name || sender_code).slice(0, 50)}: 🔒 Neue Nachricht`
            : clean.startsWith("🔏")
            ? `${String(sender_name || sender_code).slice(0, 50)}: 🔏 Besiegelung`
            : clean.startsWith(MSGR_IMG_MARK)
              ? `${String(sender_name || sender_code).slice(0, 50)}: 📷 Bild`
              : clean.startsWith("🥚|")
                ? `${String(sender_name || sender_code).slice(0, 50)}: 🥚 Dein Easter Egg Helfer`
              : clean.startsWith("🎤VOX|")
                ? `${String(sender_name || sender_code).slice(0, 50)}: 🎤 Sprachnachricht`
                : `${String(sender_name || sender_code).slice(0, 50)}: ${stripQuote(clean).slice(0, 80)}`,
          isMsgCode(sender_code) ? "/chat/" : "/",
          "chat",
          `chat-${sender_code}`,
        ),
        new Promise((r) => setTimeout(() => r(false), 4000)),
      ]);
    } catch {}
    // message = bereinigter Text, damit der Absender sieht was ankam
    res.json({ success: true, id: ins.rows[0].id, message: clean, delivered, pending });
  } catch (e) {
    console.error("POST /api/message:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Nachrichten abrufen ───────────────────────────────────────────────────────
// Gibt alle Chat-Nachrichten für einen Empfänger zurück.
// Optional: ?spot_type=caching_chat für gefilterten Abruf.
// Nach dem Abrufen werden die Nachrichten als "gelesen" markiert –
// wie ein Briefkasten der geleert wird wenn man die Post holt.
app.get("/api/messages/:code", async (req, res) => {
  const code = normCode(req.params.code);
  const spot_type = String(req.query.spot_type || (isMsgCode(code) ? "messenger_chat" : "caching_chat"));
  const token = req.query.token || req.headers["x-spotme-token"];

  if (!token) return res.status(401).json({ error: "Token fehlt" });

  try {
    if (!(await authCheck(code, String(token)))) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }

    // Client meldet beim Abholen, mit wem er gerade im Chatfenster ist (nur Messenger)
    if (isMsgCode(code)) {
      const act = req.query.active ? normCode(String(req.query.active)) : "";
      if (act && isMsgCode(act)) msgrActive.set(code, { partner: act, ts: Date.now() });
      else msgrActive.delete(code);
      msgrTouchSeen(code); // nur wirksam, wenn der Nutzer "zuletzt online" eingeschaltet hat
    }

    // Nachrichten der letzten 48 Stunden. NICHT mehr beim Abruf als gelesen
    // markieren: geht die Antwort unterwegs verloren (Mobilfunk), wären die
    // Nachrichten sonst für immer weg. Der Client bestätigt mit /ack.
    const { rows } = await pool.query(
      `SELECT id, sender_code, sender_name, message, spot_type, created_at
       FROM offline_messages
       WHERE recipient = $1
         AND spot_type = $2
         AND read = FALSE
         AND created_at > NOW() - INTERVAL '48 hours'
       ORDER BY id ASC
       LIMIT 200`,
      [code, spot_type],
    );

    res.json(
      rows.map((r) => ({
        ...r,
        sender_name: decrypt(r.sender_name),
        message: decrypt(r.message),
      })),
    );
  } catch (e) {
    console.error("GET /api/messages:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Empfang bestätigen – erst jetzt gelten die Nachrichten als gelesen/zugestellt
app.post("/api/messages/:code/ack", async (req, res) => {
  const { code } = req.params;
  const token = req.body?.token || req.headers["x-spotme-token"];
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 500)
    : [];
  if (!token) return res.status(401).json({ error: "Token fehlt" });
  try {
    if (!(await authCheck(code, String(token)))) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    if (ids.length) {
      await pool.query(
        "UPDATE offline_messages SET read = TRUE WHERE recipient = $1 AND id = ANY($2::int[])",
        [code, ids],
      );
    }
    res.json({ success: true, acked: ids.length });
  } catch (e) {
    console.error("POST /api/messages/ack:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Hintergrund-Verbindung: wartet bis zu 25 s auf neue Nachrichten (id > after). Nur Messenger.
app.get("/api/messenger/wait/:code", async (req, res) => {
  const code = normCode(req.params.code);
  const token = req.headers["x-spotme-token"] || req.query.token;
  if (!isMsgCode(code)) return res.status(400).json({ error: "Nur Messenger" });
  if (!token) return res.status(401).json({ error: "Token fehlt" });
  const after = Math.max(0, parseInt(req.query.after, 10) || 0);
  const fetchNew = async () => {
    const { rows } = await pool.query(
      `SELECT id, sender_code, sender_name, message
       FROM offline_messages
       WHERE recipient = $1 AND spot_type = 'messenger_chat' AND read = FALSE
         AND id > $2 AND created_at > NOW() - INTERVAL '48 hours'
       ORDER BY id ASC LIMIT 20`,
      [code, after],
    );
    return rows.map((r) => {
      let txt = "";
      try { txt = decrypt(r.message); } catch {}
      let nm = r.sender_code;
      try { nm = decrypt(r.sender_name); } catch {}
      return { id: r.id, from: r.sender_code, name: nm,
        text: txt.startsWith("🔒E2|") ? "🔒 Neue Nachricht" : txt.startsWith("🔏") ? "🔏 Besiegelung" : txt.startsWith(MSGR_IMG_MARK) ? "📷 Bild" : txt.startsWith("🎤VOX|") ? "🎤 Sprachnachricht" : txt.startsWith("🥚|") ? "🥚 Dein Easter Egg Helfer" : stripQuote(txt).slice(0, 80), ctrl: txt.startsWith("🔏") };
    });
  };
  try {
    if (!(await authCheck(code, String(token)))) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    const items = await fetchNew();
    if (items.length) return res.json({ items });
    // nowait=1: sofort antworten und nur die neueste ungelesene id nennen (Startpunkt für den Dienst)
    if (req.query.nowait === "1") {
      const m = await pool.query(
        `SELECT COALESCE(MAX(id), 0) AS last FROM offline_messages
         WHERE recipient = $1 AND spot_type = 'messenger_chat' AND read = FALSE
           AND created_at > NOW() - INTERVAL '48 hours'`,
        [code],
      );
      return res.json({ items: [], last: Number(m.rows[0].last) });
    }
    let done = false;
    let timer;
    const drop = () => {
      const st = msgrWaiters.get(code);
      if (st) { st.delete(finish); if (!st.size) msgrWaiters.delete(code); }
    };
    const finish = async () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      drop();
      try { res.json({ items: await fetchNew() }); } catch { if (!res.headersSent) res.json({ items: [] }); }
    };
    let set = msgrWaiters.get(code);
    if (!set) { set = new Set(); msgrWaiters.set(code, set); }
    while (set.size >= 3) { const old = set.values().next().value; set.delete(old); old(); }
    set.add(finish);
    timer = setTimeout(finish, MSGR_WAIT_MS);
    req.on("close", () => { if (done) return; done = true; clearTimeout(timer); drop(); });
  } catch (e) {
    console.error("GET /api/messenger/wait:", e.message);
    if (!res.headersSent) res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.delete("/api/offline-message/:id", async (req, res) => {
  const { id } = req.params;
  const { code, token, spot = "gay" } = req.body;

  if (!code || !token) return res.status(401).json({ error: "Token fehlt" });

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2",
      [code, spot],
    );
    if (!auth.rows.length || auth.rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    await pool.query(
      "UPDATE offline_messages SET read = TRUE WHERE id = $1 AND recipient = $2",
      [id, code],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.delete("/api/offline-messages/:code", async (req, res) => {
  const { code } = req.params;
  const token = req.body?.token || req.headers["x-spotme-token"];
  const spot = req.body?.spot || "gay";

  if (!token) return res.status(401).json({ error: "Token fehlt" });

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2",
      [code, spot],
    );
    if (!auth.rows.length || auth.rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    await pool.query(
      "UPDATE offline_messages SET read = TRUE WHERE recipient = $1",
      [code],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// PROFILE COMMENTS (Story-Kommentare)
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/profile-comment", async (req, res) => {
  const {
    profileCode,
    profileSpot = "dates",
    senderCode,
    senderName,
    message,
  } = req.body;

  if (!profileCode || !senderCode || !senderName || !message) {
    return res.status(400).json({
      error: "profileCode, senderCode, senderName, message erforderlich",
    });
  }

  const clean = message.trim().slice(0, 140);
  if (!clean.length) {
    return res.status(400).json({ error: "Nachricht ist leer" });
  }

  if (/https?:\/\/|www\./i.test(clean)) {
    return res.status(400).json({ error: "Keine Links erlaubt" });
  }

  try {
    await pool.query(
      `INSERT INTO profile_comments (profile_code, profile_spot, sender_code, sender_name, message, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        profileCode,
        profileSpot,
        senderCode,
        encrypt(senderName.slice(0, 50)),
        encrypt(clean),
        Date.now(),
      ],
    );

    console.log(
      `💬 Kommentar: ${senderName} → ${profileCode}: "${clean.slice(0, 30)}..."`,
    );
    res.json({ success: true });
  } catch (e) {
    console.error("POST /api/profile-comment:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.get("/api/profile-comments/:code", async (req, res) => {
  const { code } = req.params;
  const spot = req.query.spot || "dates";

  try {
    const { rows } = await pool.query(
      `SELECT id, sender_code AS "senderCode", sender_name AS "senderName",
              message, created_at AS "createdAt"
       FROM profile_comments
       WHERE profile_code = $1 AND profile_spot = $2
       ORDER BY created_at DESC
       LIMIT 999`,
      [code, spot],
    );
    res.json(
      rows.map((r) => ({
        ...r,
        senderName: decrypt(r.senderName),
        message: decrypt(r.message),
      })),
    );
  } catch (e) {
    console.error("GET /api/profile-comments:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.delete("/api/profile-comment/:id", async (req, res) => {
  const { id } = req.params;
  const { code, token, spot = "dates" } = req.body;

  if (!code || !token) {
    return res.status(401).json({ error: "Token fehlt" });
  }

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2",
      [code, spot],
    );
    if (!auth.rows.length || auth.rows[0].token !== token) {
      return res
        .status(403)
        .json({ error: "Nur der Profilinhaber kann Kommentare löschen" });
    }

    const comment = await pool.query(
      "SELECT id FROM profile_comments WHERE id = $1 AND profile_code = $2 AND profile_spot = $3",
      [id, code, spot],
    );
    if (!comment.rows.length) {
      return res.status(404).json({ error: "Kommentar nicht gefunden" });
    }

    await pool.query("DELETE FROM profile_comments WHERE id = $1", [id]);
    console.log(`🗑️ Kommentar gelöscht: ID ${id} von Profil ${code}`);
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/profile-comment:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// EINLADUNGEN (Messenger – RAM)
// ══════════════════════════════════════════════════════════════════════════════

const invites = {}; // { empfaengerCode: [{ from, to, ts, room }] }

// Cleanup: Einladungen nach 2 Stunden löschen
setInterval(() => {
  const now = Date.now();
  for (const code of Object.keys(invites)) {
    invites[code] = invites[code].filter(
      (i) => now - i.ts < 2 * 60 * 60 * 1000,
    );
    if (invites[code].length === 0) delete invites[code];
  }
}, 60000);

// Einladung zum Messenger

app.post("/api/invites/send", async (req, res) => {
  // time_start und time_end aus dem Body lesen – das war vorher vergessen
  const { from, to, spot_id, time_start, time_end } = req.body;

  if (!from || !to || from.length !== 6 || to.length !== 6) {
    return res.status(400).json({ error: "Ungültige Codes" });
  }
  if (from === to) {
    return res.status(400).json({ error: "Selbst-Einladung nicht möglich" });
  }

  // ── RAM (wie bisher, aber jetzt MIT Zeitdaten) ──────────────────────────
  if (!invites[to]) invites[to] = [];
  const exists = invites[to].find((i) => i.from === from);
  if (!exists) {
    const room = [from, to].sort().join("-");
    invites[to].push({
      from,
      to,
      ts: Date.now(),
      room,
      // NEU: Zeitfenster mitspeichern damit der RAM-Kanal auch die Zeit kennt
      time_start: time_start || Date.now(),
      time_end: time_end || Date.now() + 7 * 24 * 60 * 60 * 1000,
    });
    console.log(`📨 Einladung: ${from} → ${to} (Raum ${room})`);
  }

  // ── Datenbank (nur wenn spot_id vorhanden) ──────────────────────────────
  if (spot_id) {
    try {
      // Fallback-Werte falls kein Zeitfenster mitgeschickt wurde –
      // das kann passieren wenn jemand den Chat-Button ohne Modal nutzt
      const ts = time_start || Date.now();
      const te = time_end || ts + 7 * 24 * 60 * 60 * 1000;

      await pool.query(
        `INSERT INTO spot_cache_invites
           (from_code, to_code, spot_id, time_start, time_end, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6)
         ON CONFLICT DO NOTHING`,
        [from, to, spot_id, ts, te, Date.now()],
        //                   ↑  ↑
        // Jetzt kommen die echten Zeitwerte aus dem Frontend-Modal,
        // nicht mehr der berechnete Standardwert vom Server
      );
    } catch (e) {
      console.error("DB invite error:", e.message);
    }
  }

  res.json({ success: true });
});

// Liefert alle Einladungen für einen Nutzer (als Sender UND Empfänger)
// inklusive Status – das ist der Unterschied zum RAM-Endpunkt
app.get("/api/spotcache/invites/:code", async (req, res) => {
  const { code } = req.params;
  try {
    await purgeMissedInvites(code); // Zeitfenster ohne Check-in vorbei → bei beiden weg
    const { rows } = await pool.query(
      // Wir joinieren die profiles-Tabelle ZWEIMAL – einmal für den Sender (pf)
      // und einmal für den Empfänger (pt). LEFT JOIN statt INNER JOIN damit die
      // Einladung auch erscheint wenn ein Profil zwischenzeitlich gelöscht wurde.
      // Die Namen sind verschlüsselt gespeichert und werden unten entschlüsselt.
      `SELECT i.*,
              u.name  AS spot_name,
              u.lat,
              u.lng,
              pf.name AS from_name_enc,
              pt.name AS to_name_enc
       FROM spot_cache_invites i
       JOIN user_spots u   ON u.id       = i.spot_id
       LEFT JOIN profiles pf ON pf.code  = i.from_code AND pf.spot = 'caching'
       LEFT JOIN profiles pt ON pt.code  = i.to_code   AND pt.spot = 'caching'
       WHERE i.from_code = $1 OR i.to_code = $1
       ORDER BY i.created_at DESC`,
      [code],
    );

    // Namen entschlüsseln bevor sie ans Frontend gehen –
    // decrypt() gibt null zurück wenn der Wert null/undefined ist, also sicher.
    const invViewer = await spViewer(code, req.query.token);
    const invExact = await spExactIds(invViewer);
    rows.forEach((r) => spMask(r, invExact, r.spot_id));
    res.json(
      rows.map((row) => ({
        ...row,
        from_name: row.from_name_enc ? decrypt(row.from_name_enc) : null,
        to_name: row.to_name_enc ? decrypt(row.to_name_enc) : null,
        // Rohdaten entfernen damit keine verschlüsselten Werte ans Frontend gelangen
        from_name_enc: undefined,
        to_name_enc: undefined,
      })),
    );
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Einladung annehmen oder ablehnen
app.patch("/api/spotcache/invite/:id", async (req, res) => {
  const { id } = req.params;
  const { status, code } = req.body;

  if (!["accepted", "declined"].includes(status)) {
    return res.status(400).json({ error: "Ungültiger Status" });
  }

  try {
    const result = await pool.query(
      // Nur der Empfänger (to_code) darf antworten – Sicherheits-Check
      `UPDATE spot_cache_invites SET status = $1
       WHERE id = $2 AND to_code = $3
       RETURNING *`,
      [status, id, code],
    );
    if (result.rowCount === 0) {
      return res.status(403).json({ error: "Nicht berechtigt" });
    }

    if (status === "accepted") {
      const invite = result.rows[0];
      const room = [invite.from_code, invite.to_code].sort().join("-");
      if (!invites[invite.from_code]) invites[invite.from_code] = [];
      invites[invite.from_code].push({
        // ← hier öffnet ein Objekt
        from: invite.to_code,
        to: invite.from_code,
        ts: Date.now(),
        room,
      }); // ← Objekt geschlossen
    } // ← if-Block geschlossen
    res.json({ ok: true, invite: result.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// ADMIN – Avatar Moderation
// ══════════════════════════════════════════════════════════════════════════════

function requireAdmin(req, res, next) {
  const key = req.headers["x-admin-key"] || req.query.key;
  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) {
    return res.status(403).json({ error: "Kein Zugriff" });
  }
  next();
}

app.get("/api/admin/pending-avatars", requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT code, spot, avatar, avatar_status, updated_at
       FROM profiles
       WHERE avatar IS NOT NULL AND avatar_status = 'pending'
       ORDER BY updated_at ASC`,
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.post("/api/admin/avatar-action", requireAdmin, async (req, res) => {
  const { code, spot, action } = req.body;
  if (!code || !spot || !["approve", "reject"].includes(action)) {
    return res
      .status(400)
      .json({ error: "code, spot und action (approve/reject) erforderlich" });
  }
  try {
    if (action === "approve") {
      await pool.query(
        "UPDATE profiles SET avatar_status = $1 WHERE code = $2 AND spot = $3",
        ["approved", code, spot],
      );
      console.log(`✅ Avatar freigegeben: ${code} (${spot})`);
    } else {
      await pool.query(
        "UPDATE profiles SET avatar = NULL, avatar_status = NULL WHERE code = $1 AND spot = $2",
        [code, spot],
      );
      console.log(`❌ Avatar abgelehnt & gelöscht: ${code} (${spot})`);
    }
    res.json({ success: true, action, code, spot });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// WOCHEN‑SPOTS (anonyme 7‑Tage‑Spots für spot-woche.html)
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/weekly-spots", async (req, res) => {
  const { code, token, name, category, description, lat, lng, meetingAt } =
    req.body;
  if (!code || !token || !name || lat == null || lng == null) {
    return res
      .status(400)
      .json({ error: "code, token, name, lat, lng erforderlich" });
  }
  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2 AND token IS NOT NULL",
      [code, "caching"],
    );
    if (!auth.rows.length || auth.rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    const tokenId = crypto.randomBytes(16).toString("hex");
    const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    // Hier die Änderung: meetingAt ist bereits ISO-String, keine Umwandlung in Millisekunden
    const meetingTimestamp = meetingAt ? meetingAt : null;
    await pool.query(
      `INSERT INTO weekly_spots (token, code, name, category, description, lat, lng, meeting_at, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        tokenId,
        code,
        name,
        category || null,
        description || null,
        lat,
        lng,
        meetingTimestamp,
        expiresAt,
        now,
      ],
    );
    res.json({ success: true, spot: { token: tokenId, name } });
  } catch (e) {
    console.error("POST /api/weekly-spots:", e.message);
    res.status(500).json({ error: "Fehler beim Erstellen" });
  }
});

app.get("/api/weekly-spots/mine", async (req, res) => {
  const { code, token } = req.query;
  if (!code || !token)
    return res.status(400).json({ error: "code und token erforderlich" });
  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2 AND token IS NOT NULL",
      [code, "caching"],
    );
    if (!auth.rows.length || auth.rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    const now = Date.now();
    const { rows } = await pool.query(
      `SELECT token, name, category, description, lat, lng, meeting_at, expires_at, checkin_count
       FROM weekly_spots WHERE code = $1 AND expires_at > $2 ORDER BY created_at DESC`,
      [code, now],
    );
    res.json(rows);
  } catch (e) {
    console.error("GET /api/weekly-spots/mine:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.delete("/api/weekly-spots/:token", async (req, res) => {
  const { token } = req.params;
  const { code, token: authToken } = req.body;
  if (!code || !authToken)
    return res.status(400).json({ error: "code und token erforderlich" });
  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND spot = $2 AND token IS NOT NULL",
      [code, "caching"],
    );
    if (!auth.rows.length || auth.rows[0].token !== authToken) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    const result = await pool.query(
      "DELETE FROM weekly_spots WHERE token = $1 AND code = $2",
      [token, code],
    );
    if (result.rowCount === 0)
      return res
        .status(404)
        .json({ error: "Nicht gefunden oder nicht berechtigt" });
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/weekly-spots/:token:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.get("/api/weekly-spots/:token", async (req, res) => {
  const { token } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT token, code AS owner_code, name, category, description, lat, lng, meeting_at, expires_at, checkin_count
       FROM weekly_spots WHERE token = $1 AND expires_at > $2`,
      [token, Date.now()],
    );
    if (!rows.length)
      return res
        .status(404)
        .json({ error: "Spot nicht gefunden oder abgelaufen" });
    const w = rows[0];
    // Genau nur für den Ersteller (Code + Token); alle anderen: ungefährer Bereich, bis sie vor Ort einchecken
    const isOwner = !!(await spViewer(req.query.code, req.query.token)) && String(req.query.code) === String(w.owner_code);
    delete w.owner_code;
    if (!isOwner) spMask(w, new Set(), w.token); else w.location_hidden = false;
    res.json(w);
  } catch (e) {
    console.error("GET /api/weekly-spots/:token:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.post("/api/weekly-spots/:token/checkin", async (req, res) => {
  const { token } = req.params;
  const { code, lat, lng } = req.body || {};
  const vtoken = (req.body || {}).vtoken || (req.body || {}).userToken;
  try {
    const cur = await pool.query(
      `SELECT lat, lng FROM weekly_spots WHERE token = $1 AND expires_at > $2`,
      [token, Date.now()],
    );
    if (!cur.rows.length)
      return res
        .status(404)
        .json({ error: "Spot nicht gefunden oder abgelaufen" });
    // Einchecken geht nur vor Ort (100 m, vom Server geprüft – der echte Punkt wird nicht verraten)
    if (lat == null || lng == null || !isFinite(+lat) || !isFinite(+lng))
      return res.status(400).json({ error: "Standort nötig zum Einchecken" });
    if (spDistM(lat, lng, cur.rows[0].lat, cur.rows[0].lng) > SP_CHECKIN_RADIUS_M)
      return res.status(400).json({ error: "Nicht nah genug am Spot (100 m)", near: false });

    const result = await pool.query(
      `UPDATE weekly_spots SET checkin_count = checkin_count + 1
       WHERE token = $1 AND expires_at > $2
       RETURNING checkin_count, name, code`,
      [token, Date.now()],
    );
    if (result.rowCount === 0)
      return res
        .status(404)
        .json({ error: "Spot nicht gefunden oder abgelaufen" });

    const { checkin_count, name, code: ownerCode } = result.rows[0];
    // Push an Wochen-Spot Ersteller (fire-and-forget)
    sendPushToCode(
      ownerCode,
      "🗓️ Neuer Check-in",
      `Jemand hat deinen Wochen-Spot „${name}" besucht`,
      `/spot-woche.html?token=${token}`,
      "weekly",
    );

    // Genauer Punkt nur für angemeldete Profile (keine Gäste) nach erfolgreichem Check-in
    const out = { success: true, label: "anonym", count: checkin_count };
    const v = await spViewer(code, vtoken);
    if (v) {
      const g = await pool.query("SELECT guest FROM profiles WHERE code = $1 AND spot = 'caching' LIMIT 1", [v]);
      if (g.rows.length && !g.rows[0].guest) out.exact = { lat: +cur.rows[0].lat, lng: +cur.rows[0].lng };
    }
    res.json(out);
  } catch (e) {
    console.error("POST /api/weekly-spots/:token/checkin:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SPOTCACHE – GEHEIME TREFFPUNKTE
// ══════════════════════════════════════════════════════════════════════════════

// 1️⃣ Matching: gemeinsame Wünsche + nahe Profile
app.get("/api/spotcache/match/:code", async (req, res) => {
  const { code } = req.params;
  const spot = req.query.spot || "gay";
  const now = Date.now();

  try {
    const myProfile = await pool.query(
      "SELECT wish_tags, offer_tags, region FROM profiles WHERE code = $1 AND spot = $2 AND visible_until > $3",
      [code, spot, now],
    );
    if (!myProfile.rows.length) return res.json({ matches: [] });
    const my = myProfile.rows[0];
    const myWishes = my.wish_tags ? JSON.parse(decrypt(my.wish_tags)) : [];

    const candidates = await pool.query(
      `
      SELECT p.code, p.name, p.city, p.region,
             p.wish_tags, p.offer_tags,
             l.lat, l.lng
      FROM profiles p
      LEFT JOIN LATERAL (
        SELECT data->>'lat' AS lat, data->>'lng' AS lng
        FROM (
          SELECT value::jsonb AS data
          FROM jsonb_each((SELECT jsonb_object_agg(key, value) FROM (SELECT * FROM location_cache) t))
        ) sub
        WHERE key = p.code || ':' || $2
        LIMIT 1
      ) l ON true
      WHERE p.code <> $1 AND p.spot = $2 AND p.visible_until > $3
    `,
      [code, spot, now],
    );

    const matches = candidates.rows
      .filter((c) => {
        const theirWishes = c.wish_tags ? JSON.parse(decrypt(c.wish_tags)) : [];
        return theirWishes.some((w) => myWishes.includes(w));
      })
      .map((c) => {
        const theirWishes = c.wish_tags ? JSON.parse(decrypt(c.wish_tags)) : [];
        const common = myWishes.filter((w) => theirWishes.includes(w));
        return {
          code: c.code,
          name: decrypt(c.name),
          city: c.city,
          region: c.region,
          commonWishes: common,
          lat: c.lat ? parseFloat(c.lat) : null,
          lng: c.lng ? parseFloat(c.lng) : null,
        };
      });
    res.json({ matches });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Matching fehlgeschlagen" });
  }
});

// 2️⃣ Cache-Anfrage senden
app.post("/api/spotcache/request", async (req, res) => {
  const { from, to, wish } = req.body;
  if (!from || !to || !wish)
    return res.status(400).json({ error: "Fehlende Felder" });

  try {
    const existing = await pool.query(
      `SELECT id FROM spot_cache_requests
       WHERE from_code = $1 AND to_code = $2 AND wish = $3 AND status IN ('pending','accepted')`,
      [from, to, wish],
    );
    if (existing.rows.length)
      return res.status(409).json({ error: "Bereits angefragt" });

    await pool.query(
      `INSERT INTO spot_cache_requests (from_code, to_code, wish, status, created_at)
       VALUES ($1, $2, $3, 'pending', $4)`,
      [from, to, wish, Date.now()],
    );
    res.json({ success: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler beim Erstellen" });
  }
});

// 3️⃣ Eigene Anfragen anzeigen
app.get("/api/spotcache/requests/:code", async (req, res) => {
  const { code } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT id, from_code AS "from", to_code AS "to", wish, status,
              location_lat AS lat, location_lng AS lng, unlocked_at
       FROM spot_cache_requests
       WHERE (from_code = $1 OR to_code = $1) AND status != 'declined'
       ORDER BY created_at DESC`,
      [code],
    );
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler beim Abrufen" });
  }
});

// 4️⃣ Auf Anfrage antworten
app.post("/api/spotcache/respond", async (req, res) => {
  const { id, code, action } = req.body; // action: 'accept' | 'decline'
  if (!id || !code || !["accept", "decline"].includes(action)) {
    return res.status(400).json({ error: "Ungültige Parameter" });
  }

  try {
    const request = await pool.query(
      `SELECT * FROM spot_cache_requests WHERE id = $1`,
      [id],
    );
    if (!request.rows.length)
      return res.status(404).json({ error: "Nicht gefunden" });

    const reqData = request.rows[0];
    if (reqData.to_code !== code && reqData.from_code !== code) {
      return res.status(403).json({ error: "Keine Berechtigung" });
    }

    if (action === "decline") {
      await pool.query(
        `UPDATE spot_cache_requests SET status = 'declined' WHERE id = $1`,
        [id],
      );
      return res.json({ success: true, status: "declined" });
    }

    // Empfänger akzeptiert
    if (reqData.status === "pending" && reqData.to_code === code) {
      await pool.query(
        `UPDATE spot_cache_requests SET status = 'accepted' WHERE id = $1`,
        [id],
      );

      // Gegenseitige Anfrage prüfen
      const reciprocal = await pool.query(
        `SELECT id FROM spot_cache_requests
         WHERE from_code = $1 AND to_code = $2 AND wish = $3 AND status = 'accepted'`,
        [reqData.to_code, reqData.from_code, reqData.wish],
      );
      if (reciprocal.rows.length) {
        await unlockCache(reqData, reciprocal.rows[0].id);
      }
      return res.json({ success: true, status: "accepted" });
    }

    res.status(400).json({ error: "Ungültiger Zustand" });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler" });
  }
});

// Hilfsfunktion: Treffpunkt generieren und beide Requests updaten
async function unlockCache(reqA, reqBId) {
  const latA = reqA.location_lat || 39.47;
  const lngA = reqA.location_lng || -0.38;
  const requestB = await pool.query(
    `SELECT location_lat, location_lng FROM spot_cache_requests WHERE id = $1`,
    [reqBId],
  );
  const latB = requestB.rows[0]?.location_lat || 39.47;
  const lngB = requestB.rows[0]?.location_lng || -0.38;

  const midLat = (latA + latB) / 2;
  const midLng = (lngA + lngB) / 2;
  const offset = 0.01; // ~1 km
  const targetLat = midLat + (Math.random() - 0.5) * offset * 2;
  const targetLng = midLng + (Math.random() - 0.5) * offset * 2;

  const now = Date.now();
  await pool.query(
    `UPDATE spot_cache_requests SET status = 'unlocked', location_lat = $1, location_lng = $2, unlocked_at = $3
     WHERE id IN ($4, $5)`,
    [targetLat, targetLng, now, reqA.id, reqBId],
  );
}

// ══════════════════════════════════════════════════════════════════════════════
// SPOTCACHE V2 – USER SPOTS & EINLADUNGEN
// ══════════════════════════════════════════════════════════════════════════════

// 🟠 Eigenen Spot anlegen
app.post("/api/userspots", async (req, res) => {
  const {
    code,
    lat,
    lng,
    name,
    description,
    wishTag,
    image,
    area_type,
    time_pref,
    crowd_level,
    intimacy_level,
    client_id,
  } = req.body;
  if (!code || lat == null || lng == null || !name || !wishTag) {
    return res
      .status(400)
      .json({ error: "Pflichtfelder: code, lat, lng, name, wishTag" });
  }
  const token = String(req.body.token || req.headers["x-spotme-token"] || "");
  if (!token) return res.status(401).json({ error: "Token erforderlich" });
  const la = Number(lat), ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180)
    return res.status(400).json({ error: "Ungültiger Standort" });
  const cid = client_id ? String(client_id).slice(0, 64) : null;
  try {
    if (!(await authCheck(String(code), token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    // active=true ist der Standard – jeder neue Spot ist sofort sichtbar.
    // client_id = Doppel-Schutz (Offline-Postausgang sendet ggf. mehrfach).
    const ins = await pool.query(
      `INSERT INTO user_spots
         (code, lat, lng, name, description, wish_tag, image, active,
          area_type, time_pref, crowd_level, intimacy_level, created_at, client_id, country)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10, $11, $12, $13,
         COALESCE((SELECT country FROM profiles WHERE code = $1 AND spot = 'caching' LIMIT 1), 'ES'))
       ON CONFLICT (code, client_id) WHERE client_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        code,
        la,
        ln,
        name,
        description || null,
        wishTag,
        image || null,
        area_type || null,
        time_pref || null,
        crowd_level || null,
        intimacy_level || null,
        Date.now(),
        cid,
      ],
    );
    if (ins.rows.length) return res.json({ success: true, id: ins.rows[0].id });
    const ex = await pool.query(
      "SELECT id FROM user_spots WHERE code = $1 AND client_id = $2",
      [code, cid],
    );
    res.json({ success: true, id: ex.rows[0] && ex.rows[0].id, duplicate: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler beim Speichern" });
  }
});

// 🌍 Alle öffentlichen Spots abrufen (für die Karte)
// Nur aktive Spots werden geliefert – deaktivierte Spots sind unsichtbar
app.get("/api/userspots/all", async (req, res) => {
  const noImage = req.query.noimage === "1";
  // ?country=DE → nur Spots dieses Landes (ohne Angabe: alle, wie bisher)
  const ctry = /^[A-Za-z]{2}$/.test(String(req.query.country || ""))
    ? String(req.query.country).toUpperCase()
    : null;
  try {
    const { rows } = await pool.query(
      `SELECT id, code, lat, lng, name, description, wish_tag AS "wishTag",
              ${noImage ? "NULL AS image" : "CASE WHEN image_status = 'approved' THEN image ELSE NULL END AS image"},
              active, area_type, time_pref, crowd_level, intimacy_level, created_at, COALESCE(country,'ES') AS country
       FROM user_spots
       WHERE active = true
         AND ($1::text IS NULL OR COALESCE(country,'ES') = $1)
       ORDER BY created_at DESC`,
      [ctry],
    );
    // Genau nur für Berechtigte (Besitzer, Favoriten), sonst ungefährer Bereich
    const viewer = await spViewer(req.query.code, req.query.token);
    const exact = await spExactIds(viewer);
    rows.forEach((r) => spMask(r, exact));
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler beim Abrufen" });
  }
});

// 🟠 Eigene Spots abrufen
// Der Eigentümer bekommt immer sein Bild zurück – unabhängig vom image_status.
// Das ist wichtig damit das Frontend beim Bearbeiten nicht null mitschickt
// und damit das Bild einer approved-Spot-Bearbeitung nicht verloren geht.
// image_status wird mitgeliefert damit das Frontend einen passenden Hinweis
// anzeigen kann: "⏳ Bild wird moderiert" vs. "✅ Bild freigegeben"
app.get("/api/userspots/:code", async (req, res) => {
  const { code } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT id, lat, lng, name, description, wish_tag AS "wishTag",
              image,           -- immer zurückgeben, nicht nach Status filtern
              image_status,    -- Frontend kann den Status selbst anzeigen
              active,
              area_type, time_pref, crowd_level, intimacy_level,
              created_at
       FROM user_spots
       WHERE code = $1
       ORDER BY created_at DESC`,
      [code],
    );
    // Eigene Spots nur mit gültigem Token genau – sonst ungefährer Bereich
    const own = (await spViewer(code, req.query.token)) ? new Set(rows.map((r) => String(r.id))) : new Set();
    rows.forEach((r) => spMask(r, own));
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler beim Abrufen" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// ÖFFENTLICHE CHECK-INS – Favoriten-Spots ohne Einladungspflicht
// Nur Nutzer mit aktivem Profil können öffentliche Check-ins ankündigen.
// Die 4-Stunden-Regel wird serverseitig geprüft – das Frontend könnte
// manipuliert werden, der Server nicht.
// ══════════════════════════════════════════════════════════════════════════════

// 📍 Öffentlichen Check-in ankündigen
app.post("/api/checkins/public", async (req, res) => {
  const { code, spot_id, checkin_at, note } = req.body;

  if (!code || !spot_id || !checkin_at) {
    return res
      .status(400)
      .json({ error: "code, spot_id und checkin_at sind Pflicht" });
  }

  // 4-Stunden-Regel: Check-in muss in der Zukunft liegen
  const fourHoursFromNow = Date.now() + 4 * 60 * 60 * 1000;
  if (checkin_at < fourHoursFromNow) {
    return res.status(400).json({
      error: "Check-in muss mindestens 4 Stunden in der Zukunft liegen",
    });
  }

  try {
    // Aktives Profil prüfen – nur wer ein Profil hat darf einchecken
    const profile = await pool.query(
      `SELECT name FROM profiles WHERE code = $1 AND spot = 'caching'`,
      [code],
    );
    if (!profile.rows.length) {
      return res.status(403).json({ error: "Kein aktives Profil gefunden" });
    }

    // Spot muss als Favorit gespeichert sein
    const fav = await pool.query(
      `SELECT 1 FROM spot_favorites WHERE code = $1 AND spot_id = $2`,
      [code, spot_id],
    );
    if (!fav.rows.length) {
      return res
        .status(403)
        .json({ error: "Spot ist nicht in deinen Favoriten" });
    }

    // Check-in ankündigen
    const result = await pool.query(
      `INSERT INTO spot_checkins_public (spot_id, code, checkin_at, note, status, created_at)
       VALUES ($1, $2, $3, $4, 'planned', $5)
       RETURNING id`,
      [spot_id, code, checkin_at, note || null, Date.now()],
    );

    // Alle anderen Favoriten dieses Spots benachrichtigen
    const spotData = await pool.query(
      `SELECT name FROM user_spots WHERE id = $1`,
      [spot_id],
    );
    const spotName = spotData.rows[0]?.name || "Spot";
    const profileName = decrypt(profile.rows[0].name) || code;
    const timeStr = new Date(checkin_at).toLocaleString("de-DE", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });

    const otherFavs = await pool.query(
      `SELECT code FROM spot_favorites WHERE spot_id = $1 AND code != $2`,
      [spot_id, code],
    );
    for (const fav of otherFavs.rows) {
      await pool.query(
        `INSERT INTO offline_messages
           (recipient, sender_code, sender_name, message, spot_type)
         VALUES ($1, $2, $3, $4, 'public_checkin')`,
        [
          fav.code,
          code,
          profileName,
          `📍 ${profileName} ist am ${timeStr} bei "${spotName}"`,
        ],
      );
    }

    console.log(
      `📍 Öffentlicher Check-in: ${code} @ Spot ${spot_id} um ${timeStr}`,
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (e) {
    console.error("POST /api/checkins/public:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// 📍 Öffentliche Check-ins für einen Spot abrufen
// Zeigt alle geplanten Check-ins aller Favoriten – mit Profilnamen.
// Nur aktive (noch nicht abgelaufene) Check-ins werden angezeigt.
app.get("/api/checkins/public/:spotId", async (req, res) => {
  const { spotId } = req.params;
  const now = Date.now();
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.code, c.checkin_at, c.note, c.status,
              p.name AS profile_name_enc
       FROM spot_checkins_public c
       LEFT JOIN profiles p ON p.code = c.code AND p.spot = 'caching'
       WHERE c.spot_id = $1
         AND c.checkin_at > $2
         AND c.status = 'planned'
       ORDER BY c.checkin_at ASC`,
      [spotId, now],
    );
    res.json(
      rows.map((r) => ({
        ...r,
        profile_name: r.profile_name_enc ? decrypt(r.profile_name_enc) : null,
        profile_name_enc: undefined,
      })),
    );
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 📍 Eigenen öffentlichen Check-in stornieren
app.delete("/api/checkins/public/:id", async (req, res) => {
  const { id } = req.params;
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: "code erforderlich" });
  try {
    await pool.query(
      `UPDATE spot_checkins_public SET status = 'cancelled'
       WHERE id = $1 AND code = $2`,
      [id, code],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 🟠 Spot bearbeiten
app.put("/api/userspots/:id", async (req, res) => {
  const { id } = req.params;
  const { code, name, description, wishTag, image } = req.body;
  if (!code || !name || !wishTag) {
    return res.status(400).json({ error: "code, name, wishTag erforderlich" });
  }
  const token = String(req.body.token || req.headers["x-spotme-token"] || "");
  if (!token) return res.status(401).json({ error: "Token erforderlich" });
  try {
    if (!(await authCheck(String(code), token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    // Eigentümer prüfen
    const check = await pool.query(
      "SELECT code FROM user_spots WHERE id = $1",
      [id],
    );
    if (!check.rows.length)
      return res.status(404).json({ error: "Nicht gefunden" });
    if (check.rows[0].code !== code)
      return res.status(403).json({ error: "Keine Berechtigung" });

    // Felder: Pflichtfelder immer; optionale nur, wenn sie mitgeschickt wurden
    const sets = ["name=$1", "description=$2", "wish_tag=$3"];
    const vals = [String(name).slice(0, 100), description ? String(description).slice(0, 500) : null, wishTag];
    for (const [key, col] of [
      ["area_type", "area_type"],
      ["time_pref", "time_pref"],
      ["crowd_level", "crowd_level"],
      ["intimacy_level", "intimacy_level"],
    ]) {
      if (req.body[key] !== undefined) {
        vals.push(req.body[key] ? String(req.body[key]).slice(0, 60) : null);
        sets.push(`${col}=$${vals.length}`);
      }
    }
    if (image) {
      // Neues Bild mitgeschickt → speichern und auf 'pending' setzen
      // Das neue Bild muss vom Admin erneut freigegeben werden
      vals.push(image);
      sets.push(`image=$${vals.length}`, "image_status='pending'");
    }
    // Ohne neues Bild bleiben image und image_status unangetastet
    // (Schutz vor dem "versehentlichen Löschen" des pending-Bildes).
    vals.push(id);
    await pool.query(
      `UPDATE user_spots SET ${sets.join(", ")} WHERE id=$${vals.length}`,
      vals,
    );
    res.json({ success: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler beim Aktualisieren" });
  }
});

app.delete("/api/userspots/:id", async (req, res) => {
  const { id } = req.params;
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: "code fehlt" });
  const token = String((req.body && req.body.token) || req.headers["x-spotme-token"] || "");
  if (!token) return res.status(401).json({ error: "Token erforderlich" });
  try {
    if (!(await authCheck(String(code), token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    // Abhängige Daten mitlöschen (Einladungen haben einen Fremdschlüssel auf den Spot –
    // ältere Spots mit Einladungen/Favoriten/Check-ins ließen sich sonst nicht löschen).
    const own = await pool.query("SELECT 1 FROM user_spots WHERE id = $1 AND code = $2", [id, code]);
    if (!own.rows.length) return res.status(404).json({ error: "Spot nicht gefunden" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const t of ["spot_cache_invites", "spot_favorites", "spot_checkins_public"]) {
        await client.query("SAVEPOINT sp");
        try { await client.query(`DELETE FROM ${t} WHERE spot_id = $1`, [id]); await client.query("RELEASE SAVEPOINT sp"); }
        catch (e) { await client.query("ROLLBACK TO SAVEPOINT sp"); }
      }
      await client.query("DELETE FROM user_spots WHERE id = $1 AND code = $2", [id, code]);
      await client.query("COMMIT");
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (_) {}
      throw e;
    } finally { client.release(); }
    res.json({ success: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler beim Löschen" });
  }
});

// ⏸ Spot deaktivieren / reaktivieren (Soft Delete)
// PATCH statt DELETE – wir ändern nur den active-Status, löschen nichts.
// Der Spot bleibt in der Datenbank erhalten und kann jederzeit reaktiviert werden.
// Auf der Karte und in der Spot-Liste erscheint er solange active=false ist nicht mehr.
app.patch("/api/userspots/:id/toggle", async (req, res) => {
  const { id } = req.params;
  const { code, token } = req.body;

  if (!code || !token) {
    return res.status(400).json({ error: "Code und Token erforderlich" });
  }

  try {
    // Sicherheits-Check 1: Gehört dieser Spot wirklich diesem Nutzer?
    // Wir prüfen gleichzeitig ob der Spot überhaupt existiert.
    const check = await pool.query(
      `SELECT active FROM user_spots WHERE id = $1 AND code = $2`,
      [id, code],
    );
    if (!check.rows.length) {
      return res
        .status(403)
        .json({ error: "Nicht berechtigt oder Spot nicht gefunden" });
    }

    // Sicherheits-Check 2: Ist das Token gültig?
    // Ein gestohlener Code allein reicht nicht aus – das Token muss stimmen.
    const auth = await pool.query(
      `SELECT token FROM profiles WHERE code = $1 AND spot = 'caching'`,
      [code],
    );
    if (!auth.rows.length || auth.rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }

    // Mit explizitem active (true/false) wird genau dieser Zustand gesetzt – so ist
    // Wiederholen aus der Offline-Warteschlange harmlos. Ohne: Status umkehren wie bisher.
    const want = typeof req.body.active === "boolean" ? req.body.active : null;
    const result = await pool.query(
      `UPDATE user_spots
       SET active = COALESCE($3::boolean, NOT active)
       WHERE id = $1 AND code = $2
       RETURNING active`,
      [id, code, want],
    );

    const newStatus = result.rows[0].active;
    console.log(
      `🔄 Spot ${id} (${code}): ${newStatus ? "▶ aktiviert" : "⏸ deaktiviert"}`,
    );
    res.json({ success: true, active: newStatus });
  } catch (e) {
    console.error("PATCH /api/userspots/toggle:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// 🟣 Gemeinsame Spots finden (gleicher Wunsch + Nähe)
app.get("/api/userspots/common/:code1/:code2", async (req, res) => {
  const { code1, code2 } = req.params;
  try {
    const { rows } = await pool.query(
      `
      SELECT s1.id AS "spot1Id", s1.lat, s1.lng,
             s1.name AS "spotName", s1.description AS "spotDesc",
             s1.wish_tag AS "wishTag", s1.code AS "creatorCode"
      FROM user_spots s1
      JOIN user_spots s2 ON s1.wish_tag = s2.wish_tag
      WHERE s1.code = $1 AND s2.code = $2
        AND ABS(s1.lat - s2.lat) < 0.02
        AND ABS(s1.lng - s2.lng) < 0.02
      ORDER BY s1.created_at DESC
    `,
      [code1, code2],
    );
    const comExact = await spExactIds(await spViewer(code1, req.query.token));
    rows.forEach((r) => spMask(r, comExact, r.spot1Id));
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler bei der Suche" });
  }
});

// 📨 Treffpunkt-Einladung senden
app.post("/api/spotcache/invite", async (req, res) => {
  const { from, to } = req.body;
  const spotId = req.body.spot_id || req.body.spotId;
  const timeStart = req.body.time_start || req.body.timeStart;
  const timeEnd = req.body.time_end || req.body.timeEnd;

  if (!from || !to || !spotId || !timeStart || !timeEnd) {
    return res.status(400).json({ error: "Fehlende Felder" });
  }

  try {
    // Schritt 1: Alte Einladungen für diesen Spot archivieren.
    // Wir prüfen BEIDE Richtungen (A→B und B→A) weil Einladungen
    // symmetrisch sind – es ist egal wer wen zuerst eingeladen hat.
    // Wir archivieren sowohl 'accepted' als auch 'pending' Einladungen,
    // damit der UNIQUE-Constraint für den INSERT frei wird.
    await pool.query(
      `UPDATE spot_cache_invites
       SET status = 'expired'
       WHERE spot_id = $1
         AND (
           (from_code = $2 AND to_code = $3) OR
           (from_code = $3 AND to_code = $2)
         )
         AND status IN ('accepted', 'pending')
         AND time_end < $4`,
      [spotId, from, to, Date.now()],
    );

    // Schritt 2: Neue Einladung einfügen.
    // ON CONFLICT als Sicherheitsnetz – falls doch noch ein Konflikt
    // entsteht (z.B. Race Condition), wird die bestehende Einladung
    // mit den neuen Zeitwerten aktualisiert statt einen Fehler zu werfen.
    await pool.query(
      `INSERT INTO spot_cache_invites
         (from_code, to_code, spot_id, time_start, time_end, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6)
       ON CONFLICT (from_code, to_code, spot_id)
       DO UPDATE SET
         time_start = EXCLUDED.time_start,
         time_end   = EXCLUDED.time_end,
         status     = 'pending',
         created_at = EXCLUDED.created_at`,
      [from, to, spotId, timeStart, timeEnd, Date.now()],
    );

    res.json({ success: true });
    // Push an Spot-Besitzer (fire-and-forget)
    sendPushToCode(
      to,
      "📨 Neue Einladung",
      "Jemand möchte deinen Spot besuchen – tippe zum Antworten",
      "/",
      "invite",
    );
  } catch (e) {
    console.error("POST /api/spotcache/invite:", e.message);
    res.status(500).json({ error: "Fehler beim Einladen" });
  }
});

// ── Einladung beantworten (POST, erwartet action: 'accept' | 'decline') ──
app.post("/api/spotcache/invite/respond", async (req, res) => {
  const { id, code, action } = req.body;

  // Parameterprüfung
  if (!id || !code || !["accept", "decline"].includes(action)) {
    return res.status(400).json({
      error: "Ungültige Parameter. Erwartet: id, code, action (accept/decline)",
    });
  }

  try {
    // Einladung aus der Datenbank laden
    const invite = await pool.query(
      "SELECT * FROM spot_cache_invites WHERE id = $1",
      [id],
    );
    if (!invite.rows.length) {
      return res.status(404).json({ error: "Einladung nicht gefunden" });
    }

    const inv = invite.rows[0];

    // Nur der Empfänger (to_code) darf antworten
    if (inv.to_code !== code) {
      return res.status(403).json({
        error: "Keine Berechtigung – nur der Empfänger kann antworten",
      });
    }

    const status = action === "accept" ? "accepted" : "declined";

    // Status aktualisieren
    await pool.query(
      "UPDATE spot_cache_invites SET status = $1 WHERE id = $2",
      [status, id],
    );

    // Falls akzeptiert: RAM‑Einladung für den Sender anlegen (für sofortigen Chat)
    if (status === "accepted") {
      const room = [inv.from_code, inv.to_code].sort().join("-");
      if (!invites[inv.from_code]) invites[inv.from_code] = [];
      invites[inv.from_code].push({
        from: inv.to_code,
        to: inv.from_code,
        ts: Date.now(),
        room,
      });
    }

    // Push‑Benachrichtigung an den Einladungs‑Sender (fire‑and‑forget)
    sendPushToCode(
      inv.from_code,
      status === "accepted"
        ? "✅ Einladung angenommen"
        : "❌ Einladung abgelehnt",
      status === "accepted"
        ? `${code} hat deine Einladung angenommen`
        : `${code} hat deine Einladung abgelehnt`,
      "/",
      "invite",
    );

    console.log(`📨 Einladung ${id} wurde von ${code} ${status}`);
    res.json({ success: true, status });
  } catch (e) {
    console.error("POST /api/spotcache/invite/respond:", e.message);
    res
      .status(500)
      .json({ error: "Datenbankfehler beim Beantworten der Einladung" });
  }
});

// ❌ Einladung stornieren
// Sowohl Sender (from_code) als auch Empfänger (to_code) dürfen stornieren.
// Der Partner bekommt automatisch eine System-Nachricht damit er informiert ist.
// Wir setzen status = 'cancelled' statt zu löschen – so bleibt die Historie erhalten.
app.patch("/api/spotcache/invite/:id/cancel", async (req, res) => {
  const { id } = req.params;
  const { code, token } = req.body;

  if (!code || !token) {
    return res.status(400).json({ error: "Code und Token erforderlich" });
  }

  try {
    // Einladung laden und prüfen ob der anfragende Nutzer beteiligt ist.
    // Sowohl Sender als auch Empfänger dürfen stornieren.
    const inv = await pool.query(
      `SELECT i.*, u.name AS spot_name
       FROM spot_cache_invites i
       LEFT JOIN user_spots u ON u.id = i.spot_id
       WHERE i.id = $1 AND (i.from_code = $2 OR i.to_code = $2)`,
      [id, code],
    );
    if (!inv.rows.length) {
      return res
        .status(403)
        .json({ error: "Nicht berechtigt oder nicht gefunden" });
    }

    // Token validieren – ein gestohlener Code allein reicht nicht
    const auth = await pool.query(
      `SELECT token FROM profiles WHERE code = $1 AND spot = 'caching'`,
      [code],
    );
    if (!auth.rows.length || auth.rows[0].token !== token) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }

    const invite = inv.rows[0];
    const spotName = invite.spot_name || "Spot";

    // Nur aktive Einladungen können storniert werden –
    // abgelaufene oder bereits abgelehnte brauchen keine Stornierung mehr
    if (
      ["expired", "cancelled", "declined"].includes(invite.status)
    ) {
      return res
        .status(400)
        .json({ error: "Diese Einladung kann nicht mehr storniert werden" });
    }

    // Status auf 'cancelled' setzen
    await pool.query(
      `UPDATE spot_cache_invites SET status = 'cancelled' WHERE id = $1`,
      [id],
    );
    // Abbruch NACH dem beidseitigen Check-in (jederzeit möglich): die gegenseitige
    // Bestätigung ("Ihr habt euch gefunden") wird zurückgenommen, die andere Person
    // erfährt nur "Das Treffen wurde beendet" – ohne Grund. Der genaue Ort ist ab jetzt wieder verborgen.
    const afterCheckin = invite.status === "completed";
    if (afterCheckin) {
      await pool.query(
        `DELETE FROM verifications WHERE type = 'personal' AND to_spot = 'caching'
           AND ((to_code = $1 AND from_code = $2) OR (to_code = $2 AND from_code = $1))`,
        [invite.from_code, invite.to_code],
      );
    }

    // Partner bestimmen: wenn ich der Sender bin, ist der Partner der Empfänger und umgekehrt
    const partnerCode =
      invite.from_code === code ? invite.to_code : invite.from_code;

    // System-Nachricht an den Partner schicken damit er informiert wird.
    // spot_type = 'system' unterscheidet diese Nachricht von normalen Chat-Nachrichten –
    // das Frontend kann sie dann anders darstellen (z.B. grau und kursiv)
    await pool.query(
      `INSERT INTO offline_messages
         (recipient, sender_code, sender_name, message, spot_type)
       VALUES ($1, $2, $3, $4, 'system')`,
      [
        partnerCode,
        code,
        "System",
        afterCheckin
          ? "Das Treffen wurde beendet."
          : `❌ Das Treffen bei "${spotName}" wurde storniert.`,
      ],
    );
    if (afterCheckin) sendPushToCode(partnerCode, "Treffen beendet", "Das Treffen wurde beendet.", "/", "invite");

    console.log(
      `❌ Einladung ${id} storniert von ${code} → Partner ${partnerCode} informiert`,
    );
    res.json({ success: true });
  } catch (e) {
    console.error("PATCH /cancel:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// FAVORITEN – Öffentliche Spot-Kategorien ohne Einladungspflicht
// ══════════════════════════════════════════════════════════════════════════════

// ⭐ Favorit hinzufügen
app.post("/api/favorites", async (req, res) => {
  const { code, spot_id, token } = req.body;
  if (!code || !spot_id)
    return res.status(400).json({ error: "code und spot_id erforderlich" });
  try {
    // Favoriten sehen den genauen Ort → nur angemeldete Profile, keine Gäste
    if (!(await spViewer(code, token)))
      return res.status(401).json({ error: "Bitte anmelden" });
    const gq = await pool.query("SELECT guest FROM profiles WHERE code = $1 AND spot = 'caching' LIMIT 1", [code]);
    if (!gq.rows.length || gq.rows[0].guest)
      return res.status(403).json({ error: "Favoriten gibt es nur mit vollständigem Profil" });
    await pool.query(
      `INSERT INTO spot_favorites (code, spot_id, created_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (code, spot_id) DO NOTHING`,
      [code, spot_id, Date.now()],
    );
    res.json({ success: true });
  } catch (e) {
    console.error("POST /api/favorites:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ⭐ Favorit entfernen
app.delete("/api/favorites/:spotId", async (req, res) => {
  const { spotId } = req.params;
  const { code, token } = req.body;
  if (!code) return res.status(400).json({ error: "code erforderlich" });
  try {
    if (!(await spViewer(code, token)))
      return res.status(401).json({ error: "Bitte anmelden" });
    await pool.query(
      `DELETE FROM spot_favorites WHERE code = $1 AND spot_id = $2`,
      [code, spotId],
    );
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/favorites:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ⭐ Alle Favoriten eines Nutzers abrufen – mit Spot-Details und letztem Check-in
app.get("/api/favorites/:code", async (req, res) => {
  const { code } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT f.spot_id,
              u.name      AS spot_name,
              u.lat, u.lng,
              u.wish_tag  AS "wishTag",
              u.code      AS owner_code,
              -- Letzter Check-in an diesem Spot (aus verifications)
              v.created_at AS last_checkin,
              v.from_code  AS last_checkin_code,
              p.name       AS last_checkin_name_enc
       FROM spot_favorites f
       JOIN user_spots u ON u.id = f.spot_id
       -- Neuester Check-in pro Spot – LATERAL macht das effizient
       LEFT JOIN LATERAL (
         SELECT from_code, created_at
         FROM verifications
         WHERE to_code = u.code AND to_spot = 'caching' AND type = 'personal'
         ORDER BY created_at DESC
         LIMIT 1
       ) v ON true
       LEFT JOIN profiles p ON p.code = v.from_code AND p.spot = 'caching'
       WHERE f.code = $1
         AND u.active = true
       ORDER BY f.created_at DESC`,
      [code],
    );
    const favViewer = await spViewer(code, req.query.token);
    const favExact = await spExactIds(favViewer);
    rows.forEach((r) => spMask(r, favExact, r.spot_id));
    res.json(
      rows.map((r) => ({
        ...r,
        last_checkin_name: r.last_checkin_name_enc
          ? decrypt(r.last_checkin_name_enc)
          : null,
        last_checkin_name_enc: undefined,
      })),
    );
  } catch (e) {
    console.error("GET /api/favorites:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ⭐ Prüfen ob ein Spot bereits als Favorit gespeichert ist (für den ⭐-Button)
app.get("/api/favorites/:code/:spotId", async (req, res) => {
  const { code, spotId } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM spot_favorites WHERE code = $1 AND spot_id = $2`,
      [code, spotId],
    );
    res.json({ isFavorite: rows.length > 0 });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// 📍 Nähe prüfen (ohne den Standort zu verraten): nur "ja/nein" – für die Taste "Einchecken"
app.post("/api/spotcache/near", async (req, res) => {
  const { id, code, token, lat, lng } = req.body || {};
  if (!id || !code || lat == null || lng == null || !isFinite(+lat) || !isFinite(+lng))
    return res.status(400).json({ error: "Fehlende Felder" });
  try {
    if (!(await spViewer(code, token))) return res.status(401).json({ error: "Bitte anmelden" });
    if (!nearAllowed(id + ":" + code)) return res.status(429).json({ error: "Zu viele Anfragen" });
    const inv = await pool.query("SELECT * FROM spot_cache_invites WHERE id = $1", [id]);
    if (!inv.rows.length) return res.status(404).json({ error: "Nicht gefunden" });
    const i = inv.rows[0];
    if (i.from_code !== code && i.to_code !== code) return res.status(403).json({ error: "Keine Berechtigung" });
    const now = Date.now();
    const inWindow = now >= i.time_start && now <= i.time_end;
    const sp = await pool.query("SELECT lat, lng FROM user_spots WHERE id = $1", [i.spot_id]);
    if (!sp.rows.length) return res.status(404).json({ error: "Spot nicht gefunden" });
    const near = spDistM(lat, lng, sp.rows[0].lat, sp.rows[0].lng) <= SP_CHECKIN_RADIUS_M;
    res.json({ near, inWindow, status: i.status });
  } catch (e) {
    console.error("POST /api/spotcache/near:", e.message);
    res.status(500).json({ error: "Fehler" });
  }
});

// 📍 Einchecken am Treffpunkt (nur vor Ort: 100 m, vom Server geprüft)
app.post("/api/spotcache/checkin", async (req, res) => {
  const { id, code, token, lat, lng } = req.body;
  if (!id || !code || lat == null || lng == null || !isFinite(+lat) || !isFinite(+lng))
    return res.status(400).json({ error: "Fehlende Felder" });

  try {
    if (!(await spViewer(code, token)))
      return res.status(401).json({ error: "Bitte anmelden" });
    const invite = await pool.query(
      "SELECT * FROM spot_cache_invites WHERE id = $1",
      [id],
    );
    if (!invite.rows.length)
      return res.status(404).json({ error: "Nicht gefunden" });
    const inv = invite.rows[0];
    if (inv.from_code !== code && inv.to_code !== code)
      return res.status(403).json({ error: "Keine Berechtigung" });
    if (inv.status !== "accepted")
      return res.status(400).json({ error: "Noch nicht akzeptiert" });

    const now = Date.now();
    if (now < inv.time_start || now > inv.time_end)
      return res.status(400).json({ error: "Außerhalb des Zeitfensters" });

    // 100 m-Radius prüfen (Haversine)
    const spot = await pool.query(
      "SELECT lat, lng FROM user_spots WHERE id = $1",
      [inv.spot_id],
    );
    if (!spot.rows.length) return res.status(404).json({ error: "Spot nicht gefunden" });
    const dist = spDistM(lat, lng, spot.rows[0].lat, spot.rows[0].lng);
    if (dist > SP_CHECKIN_RADIUS_M)
      return res.status(400).json({ error: "Nicht nah genug am Spot (100 m)" });

    const isFrom = inv.from_code === code;
    await pool.query(
      `UPDATE spot_cache_invites SET ${isFrom ? "checked_in_from" : "checked_in_to"} = TRUE WHERE id = $1`,
      [id],
    );

    const updated = await pool.query(
      "SELECT * FROM spot_cache_invites WHERE id = $1",
      [id],
    );
    const u = updated.rows[0];
    if (u.checked_in_from && u.checked_in_to) {
      await pool.query(
        `UPDATE spot_cache_invites SET status = 'completed' WHERE id = $1`,
        [id],
      );

      // ✅ Echtheits‑Verifikation
      const nowTS = Date.now();
      await pool.query(
        `INSERT INTO verifications (to_code, to_spot, from_code, type, created_at)
         VALUES ($1, 'caching', $2, 'personal', $3)
         ON CONFLICT (to_code, to_spot, from_code, type) DO NOTHING`,
        [inv.from_code, inv.to_code, nowTS],
      );
      await pool.query(
        `INSERT INTO verifications (to_code, to_spot, from_code, type, created_at)
         VALUES ($1, 'caching', $2, 'personal', $3)
         ON CONFLICT (to_code, to_spot, from_code, type) DO NOTHING`,
        [inv.to_code, inv.from_code, nowTS],
      );

      return res.json({
        success: true,
        bothCheckedIn: true,
        message: "Ihr habt euch gefunden!",
      });
    }

    // ⭐ Favoriten benachrichtigen wenn jemand an diesem Spot eincheckt.
    // Wir holen alle Nutzer die diesen Spot als Favorit gespeichert haben,
    // ausgenommen die beiden die gerade am Treffen beteiligt sind –
    // die wissen bereits dass jemand da ist.
    try {
      const spotData = await pool.query(
        `SELECT name FROM user_spots WHERE id = $1`,
        [inv.spot_id],
      );
      const spotName = spotData.rows[0]?.name || "Spot";

      const favorites = await pool.query(
        `SELECT code FROM spot_favorites
         WHERE spot_id = $1
           AND code != $2
           AND code != $3`,
        [inv.spot_id, inv.from_code, inv.to_code],
      );

      // Für jeden Favoriten eine stille Benachrichtigung schicken
      for (const fav of favorites.rows) {
        await pool.query(
          `INSERT INTO offline_messages
             (recipient, sender_code, sender_name, message, spot_type)
           VALUES ($1, $2, $3, $4, 'favorite_checkin')`,
          [
            fav.code,
            code,
            "SpotMe",
            `⭐ Jemand ist gerade bei "${spotName}" eingecheckt!`,
          ],
        );
      }
      if (favorites.rows.length > 0) {
        console.log(
          `⭐ ${favorites.rows.length} Favoriten über Check-in bei Spot ${inv.spot_id} benachrichtigt`,
        );
      }
    } catch (e) {
      // Benachrichtigungs-Fehler soll den Check-in nicht blockieren
      console.error("Favorites notify error:", e.message);
    }

    res.json({ success: true, bothCheckedIn: false });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Fehler beim Einchecken" });
  }
});

app.get("/api/admin/pending-spot-images", requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, code, name, description, wish_tag, image, image_status, created_at
       FROM user_spots
       WHERE image IS NOT NULL AND (image_status = 'pending' OR image_status IS NULL)
       ORDER BY created_at ASC`,
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

app.post("/api/admin/spot-image-action", requireAdmin, async (req, res) => {
  const { id, action } = req.body;
  if (!id || !["approve", "reject"].includes(action)) {
    return res
      .status(400)
      .json({ error: "id und action (approve/reject) erforderlich" });
  }
  try {
    if (action === "approve") {
      await pool.query(
        `UPDATE user_spots SET image_status = 'approved' WHERE id = $1`,
        [id],
      );
      console.log(`✅ Spot-Bild freigegeben: ID ${id}`);
    } else {
      await pool.query(
        `UPDATE user_spots SET image = NULL, image_status = NULL WHERE id = $1`,
        [id],
      );
      console.log(`❌ Spot-Bild abgelehnt & gelöscht: ID ${id}`);
    }
    res.json({ success: true, action, id });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// BLUESKY INTEGRATION
// App-Passwort wird mit demselben AES-256-CBC Schlüssel (CRYPTO_KEY)
// verschlüsselt wie alle anderen sensiblen Profildaten.
// Das entschlüsselte Passwort verlässt NIEMALS den Server.
// ══════════════════════════════════════════════════════════════════════════════

// Bluesky-Accounts Tabelle (falls noch nicht vorhanden)
// Wird von initDB() gehandhabt – hier zur Referenz:
// CREATE TABLE IF NOT EXISTS bluesky_accounts (
//   id           SERIAL PRIMARY KEY,
//   code         TEXT UNIQUE NOT NULL,
//   handle       TEXT NOT NULL,
//   app_password TEXT NOT NULL,   -- AES-256-CBC verschlüsselt
//   created_at   TIMESTAMPTZ DEFAULT NOW()
// );

// AT-Protocol Hilfsfunktion – erstellt eine Bluesky-Session
async function bskyCreateSession(handle, appPassword) {
  const res = await fetch(
    "https://bsky.social/xrpc/com.atproto.server.createSession",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: handle, password: appPassword }),
    },
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Bluesky-Authentifizierung fehlgeschlagen");
  }
  return res.json();
}

// Bluesky: Links und Hashtags anklickbar machen (Facets).
// Positionen sind UTF-8-Byte-Offsets, nicht Zeichen (wichtig wegen Emoji).
function bskyFacets(text) {
  const enc = new TextEncoder();
  const byteOffset = (i) => enc.encode(text.slice(0, i)).length;
  const facets = [];

  const urlRe = /https?:\/\/[^\s]+/g;
  let m;
  while ((m = urlRe.exec(text)) !== null) {
    const url = m[0].replace(/[.,;:!?)\]]+$/, "");
    if (!url) continue;
    facets.push({
      index: {
        byteStart: byteOffset(m.index),
        byteEnd: byteOffset(m.index) + enc.encode(url).length,
      },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: url }],
    });
  }

  const tagRe = /(^|\s)#([\p{L}\p{N}_]{1,64})/gu;
  while ((m = tagRe.exec(text)) !== null) {
    const start = m.index + m[1].length;
    const tag = m[2];
    facets.push({
      index: {
        byteStart: byteOffset(start),
        byteEnd: byteOffset(start) + enc.encode("#" + tag).length,
      },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag }],
    });
  }
  return facets;
}

// AT-Protocol Hilfsfunktion – postet einen Beitrag
async function bskyPost(accessJwt, did, text) {
  const res = await fetch(
    "https://bsky.social/xrpc/com.atproto.repo.createRecord",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessJwt}`,
      },
      body: JSON.stringify({
        repo: did,
        collection: "app.bsky.feed.post",
        record: {
          $type: "app.bsky.feed.post",
          text,
          facets: bskyFacets(text),
          createdAt: new Date().toISOString(),
        },
      }),
    },
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || "Bluesky-Post fehlgeschlagen");
  }
  return res.json();
}

// ── Verbindung herstellen ────────────────────────────────────────────────────
app.post("/api/bluesky/connect", async (req, res) => {
  const { code, token, handle, appPassword } = req.body;
  if (!code || !token || !handle || !appPassword)
    return res
      .status(400)
      .json({ error: "code, token, handle, appPassword erforderlich" });

  try {
    // Auth prüfen
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token))
      return res.status(403).json({ error: "Ungültiger Token" });

    // Bluesky-Credentials testen bevor wir speichern
    const session = await bskyCreateSession(handle, appPassword);

    // App-Passwort verschlüsselt speichern – nie im Klartext in der DB
    const encryptedPassword = encrypt(appPassword);

    await pool.query(
      `INSERT INTO bluesky_accounts (code, handle, app_password, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (code) DO UPDATE
         SET handle = EXCLUDED.handle,
             app_password = EXCLUDED.app_password,
             updated_at = NOW()`,
      [code, handle.toLowerCase().replace(/^@/, ""), encryptedPassword],
    );

    console.log(`🦋 Bluesky verbunden: ${handle} für ${code}`);
    res.json({ success: true, handle: session.handle });
  } catch (e) {
    console.error("POST /api/bluesky/connect:", e.message);
    res.status(400).json({ error: e.message });
  }
});

// ── Status abrufen (kein Passwort zurückgeben!) ──────────────────────────────
app.get("/api/bluesky/status/:code", async (req, res) => {
  const { token } = req.query;
  const { code } = req.params;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token))
      return res.status(403).json({ error: "Ungültiger Token" });

    const { rows } = await pool.query(
      "SELECT handle FROM bluesky_accounts WHERE code = $1",
      [code],
    );

    if (!rows.length) return res.json({ connected: false });
    // Nur Handle zurückgeben – niemals app_password
    res.json({ connected: true, handle: rows[0].handle });
  } catch (e) {
    console.error("GET /api/bluesky/status:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Spot auf Bluesky teilen ──────────────────────────────────────────────────
app.post("/api/bluesky/share-spot", async (req, res) => {
  const { code, token, spotId, message } = req.body;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token))
      return res.status(403).json({ error: "Ungültiger Token" });

    // Bluesky-Konto + verschlüsseltes Passwort holen
    const { rows } = await pool.query(
      "SELECT handle, app_password FROM bluesky_accounts WHERE code = $1",
      [code],
    );
    if (!rows.length)
      return res.status(404).json({ error: "Kein Bluesky-Konto verknüpft" });

    // Passwort serverseitig entschlüsseln – verlässt diesen Scope nicht
    const appPassword = decrypt(rows[0].app_password);
    const session = await bskyCreateSession(rows[0].handle, appPassword);

    // Nachrichtentext (vom Client oder Standard-Fallback)
    const postText =
      message?.slice(0, 300) ||
      `📍 Ich habe einen neuen Spot auf SpotMe Caching entdeckt! #SpotMe #Caching`;

    const result = await bskyPost(session.accessJwt, session.did, postText);

    console.log(`🦋 Bluesky-Post: ${rows[0].handle} → ${result.uri}`);
    res.json({ success: true, uri: result.uri });
  } catch (e) {
    console.error("POST /api/bluesky/share-spot:", e.message);
    res.status(400).json({ error: e.message });
  }
});

// ── Verbindung trennen ───────────────────────────────────────────────────────
app.delete("/api/bluesky/disconnect", async (req, res) => {
  const { code, token } = req.body;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token))
      return res.status(403).json({ error: "Ungültiger Token" });

    await pool.query("DELETE FROM bluesky_accounts WHERE code = $1", [code]);
    console.log(`🔌 Bluesky getrennt: ${code}`);
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/bluesky/disconnect:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});
// ══════════════════════════════════════════════════════════════════════════════

// Helper – sendet Push an alle Geräte eines Nutzers.
// Fire-and-forget (kein await nötig), blockiert den Request-Handler nicht.
// Abgelaufene Subscriptions (410/404) werden automatisch aus der DB gelöscht.
async function sendPushToCode(code, title, body, url = "/", category = null, tag = null) {
  // Nutzer-Einstellungen: Silent / „nur Browser“ / aus → kein Push aufs Gerät
  if (category) {
    try {
      const allowed = await notify.route([code], category, { title, body, url });
      if (!allowed.has(String(code))) return false;
    } catch (e) { console.error("notify route:", e.message); }
  }
  if (!process.env.VAPID_PUBLIC_KEY) return false;
  try {
    const { rows } = await pool.query(
      "SELECT * FROM push_subscriptions WHERE code = $1",
      [code],
    );
    if (!rows.length) return false;
    const payload = JSON.stringify({
      title,
      body,
      url,
      // Gleicher Tag = Benachrichtigung wird ersetzt/zusammengefasst statt gestapelt
      tag: tag || (category ? `spotme-${category}` : `spotme-${Date.now()}`),
    });

    // Awaiten statt fire-and-forget: Aufrufer braucht das Ergebnis für den
    // "Zugestellt"-Haken beim Absender (KEIN Lesestatus, nur ob die
    // Benachrichtigung erfolgreich an den Push-Dienst übergeben wurde).
    const results = await Promise.allSettled(
      rows.map((sub) =>
        webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payload,
        ),
      ),
    );

    // Abgelaufene Subscriptions aufräumen
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        const err = r.reason;
        if (err?.statusCode === 410 || err?.statusCode === 404) {
          pool
            .query("DELETE FROM push_subscriptions WHERE endpoint = $1", [
              rows[i].endpoint,
            ])
            .catch(() => {});
        }
      }
    });

    return results.some((r) => r.status === "fulfilled");
  } catch (e) {
    console.error("sendPushToCode:", e.message);
    return false;
  }
}

// Öffentlichen VAPID-Key ans Frontend liefern
app.get("/api/push/vapid-public-key", (req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || null });
});

// Push-Subscription speichern
app.post("/api/push/subscribe", async (req, res) => {
  const { code, token, subscription } = req.body;
  if (!code || !token || !subscription?.endpoint) {
    return res
      .status(400)
      .json({ error: "code, token, subscription erforderlich" });
  }
  // Endpoint prüfen: nur https, keine internen Adressen (kein Missbrauch als Server-Anfrage-Ziel)
  let ep;
  try { ep = new URL(String(subscription.endpoint)); } catch { ep = null; }
  const host = ep ? ep.hostname.toLowerCase() : "";
  const internal =
    !ep || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") ||
    /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host) ||
    host === "::1" || host.startsWith("[");
  if (!ep || ep.protocol !== "https:" || internal || String(subscription.endpoint).length > 1000) {
    return res.status(400).json({ error: "Ungültiger Push-Endpunkt (nur https, öffentlich)" });
  }
  const p256dh = subscription.keys && subscription.keys.p256dh;
  const authKey = subscription.keys && subscription.keys.auth;
  if (!p256dh || !authKey) {
    return res.status(400).json({ error: "Abo ohne Schlüssel (keys.p256dh/auth fehlen) – dieser Browser liefert keine vollständige Push-Subscription" });
  }
  try {
    const authRes = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    if (!authRes.rows.length || !authRes.rows.some((r) => r.token === token)) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    await pool.query(
      `INSERT INTO push_subscriptions (code, endpoint, p256dh, auth)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (code, endpoint) DO UPDATE
         SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
      [code, String(subscription.endpoint), String(p256dh), String(authKey)],
    );
    console.log(`🔔 Push registriert: ${code} (${host})`);
    res.json({ success: true });
  } catch (e) {
    console.error("POST /api/push/subscribe:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Push-Subscription löschen
app.delete("/api/push/unsubscribe", async (req, res) => {
  const { code, token, endpoint } = req.body;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });
  try {
    const authRes = await pool.query(
      "SELECT token FROM profiles WHERE code = $1 AND token IS NOT NULL",
      [code],
    );
    if (!authRes.rows.length || !authRes.rows.some((r) => r.token === token)) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    if (endpoint) {
      await pool.query(
        "DELETE FROM push_subscriptions WHERE code=$1 AND endpoint=$2",
        [code, endpoint],
      );
    } else {
      await pool.query("DELETE FROM push_subscriptions WHERE code=$1", [code]);
    }
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/push/unsubscribe:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// WAYPOINT CACHING
// Öffentliche Geocaching-Routen mit Wissensfragen an jedem WayPoint.
// Sicherheitsprinzip: Koordinaten von WayPoint N+1 werden NIEMALS an den
// Client gesendet bevor WayPoint N serverseitig korrekt beantwortet wurde.
// ══════════════════════════════════════════════════════════════════════════════

// ── Alle öffentlichen Routen ─────────────────────────────────────────────────
app.get("/api/wp/routes", async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT r.id, r.code, r.name, r.description, r.difficulty,
             r.play_count, r.created_at,
             COUNT(w.id)::int          AS waypoint_count,
             MIN(c.time_seconds)       AS best_time,
             COUNT(DISTINCT c.player_code)::int AS completion_count
      FROM wp_routes r
      LEFT JOIN wp_waypoints   w ON w.route_id = r.id
      LEFT JOIN wp_completions c ON c.route_id = r.id
      WHERE r.published = true
      GROUP BY r.id
      ORDER BY r.created_at DESC
    `);
    res.json(rows);
  } catch (e) {
    console.error("GET /api/wp/routes:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Route starten: gibt Metadaten + ersten WayPoint ──────────────────────────
app.post("/api/wp/routes/:id/start", async (req, res) => {
  const { player_code } = req.body;
  const routeId = +req.params.id;
  if (!player_code)
    return res.status(400).json({ error: "player_code erforderlich" });

  try {
    // Route existiert und ist veröffentlicht?
    const route = await pool.query(
      "SELECT * FROM wp_routes WHERE id=$1 AND published=true",
      [routeId],
    );
    if (!route.rows.length)
      return res.status(404).json({ error: "Route nicht gefunden" });

    // Bereits abgeschlossen?
    const done = await pool.query(
      "SELECT time_seconds FROM wp_completions WHERE route_id=$1 AND player_code=$2",
      [routeId, player_code],
    );
    if (done.rows.length) {
      return res.json({
        alreadyCompleted: true,
        time_seconds: done.rows[0].time_seconds,
      });
    }

    // Fortschritt abrufen oder neu anlegen
    const now = Date.now();
    await pool.query(
      `
      INSERT INTO wp_progress (route_id, player_code, current_index, started_at, last_activity_at)
      VALUES ($1,$2,0,$3,$3)
      ON CONFLICT (route_id, player_code) DO UPDATE SET last_activity_at=$3
    `,
      [routeId, player_code, now],
    );

    const prog = await pool.query(
      "SELECT * FROM wp_progress WHERE route_id=$1 AND player_code=$2",
      [routeId, player_code],
    );

    // Ersten noch offenen WayPoint liefern
    const wp = await pool.query(
      `SELECT id, order_index, lat, lng, question, option_a, option_b, option_c
       FROM wp_waypoints WHERE route_id=$1 AND order_index=$2`,
      [routeId, prog.rows[0].current_index],
    );
    if (!wp.rows.length)
      return res.status(404).json({ error: "Kein WayPoint gefunden" });

    // play_count nur beim echten ersten Start erhöhen
    if (prog.rows[0].current_index === 0 && prog.rows[0].started_at === now) {
      await pool.query(
        "UPDATE wp_routes SET play_count=play_count+1 WHERE id=$1",
        [routeId],
      );
    }

    const total = await pool.query(
      "SELECT COUNT(*)::int AS cnt FROM wp_waypoints WHERE route_id=$1",
      [routeId],
    );

    res.json({
      route: route.rows[0],
      waypoint: wp.rows[0],
      current_index: prog.rows[0].current_index,
      total: total.rows[0].cnt,
      started_at: prog.rows[0].started_at,
    });
  } catch (e) {
    console.error("POST /api/wp/routes/:id/start:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Antwort einreichen → gibt nächsten WayPoint oder Completion zurück ────────
app.post("/api/wp/routes/:id/answer", async (req, res) => {
  const { player_code, waypoint_index, answer } = req.body;
  const routeId = +req.params.id;
  if (!player_code || waypoint_index == null || !answer) {
    return res
      .status(400)
      .json({ error: "player_code, waypoint_index, answer erforderlich" });
  }

  try {
    const prog = await pool.query(
      "SELECT * FROM wp_progress WHERE route_id=$1 AND player_code=$2",
      [routeId, player_code],
    );
    if (!prog.rows.length)
      return res.status(403).json({ error: "Route nicht gestartet" });
    if (prog.rows[0].current_index !== +waypoint_index) {
      return res.status(409).json({ error: "Falscher WayPoint-Index" });
    }

    const wp = await pool.query(
      "SELECT * FROM wp_waypoints WHERE route_id=$1 AND order_index=$2",
      [routeId, +waypoint_index],
    );
    if (!wp.rows.length)
      return res.status(404).json({ error: "WayPoint nicht gefunden" });

    const waypoint = wp.rows[0];
    let isCorrect;
    if (waypoint.question_type === "freitext") {
      isCorrect =
        answer.trim().toLowerCase() ===
        (waypoint.correct_text || "").trim().toLowerCase();
    } else {
      isCorrect = answer.toLowerCase() === waypoint.correct_option;
    }

    if (!isCorrect) return res.json({ correct: false });

    const nextIndex = +waypoint_index + 1;
    const total = await pool.query(
      "SELECT COUNT(*)::int AS cnt FROM wp_waypoints WHERE route_id=$1",
      [routeId],
    );
    const isLast = nextIndex >= total.rows[0].cnt;

    if (isLast) {
      const timeSec = Math.round((Date.now() - prog.rows[0].started_at) / 1000);
      await pool.query(
        `
        INSERT INTO wp_completions (route_id, player_code, time_seconds)
        VALUES ($1,$2,$3)
        ON CONFLICT (route_id, player_code) DO UPDATE SET
          time_seconds = LEAST(EXCLUDED.time_seconds, wp_completions.time_seconds),
          completed_at = NOW()
      `,
        [routeId, player_code, timeSec],
      );
      await pool.query(
        "DELETE FROM wp_progress WHERE route_id=$1 AND player_code=$2",
        [routeId, player_code],
      );

      const rank = await pool.query(
        `SELECT COUNT(*)::int + 1 AS rank FROM wp_completions
         WHERE route_id=$1 AND time_seconds < $2`,
        [routeId, timeSec],
      );
      return res.json({
        correct: true,
        completed: true,
        time_seconds: timeSec,
        rank: rank.rows[0].rank,
      });
    }

    await pool.query(
      `UPDATE wp_progress SET current_index=$1, last_activity_at=$2
       WHERE route_id=$3 AND player_code=$4`,
      [nextIndex, Date.now(), routeId, player_code],
    );
    const nextWp = await pool.query(
      `SELECT id, order_index, lat, lng, question, option_a, option_b, option_c
       FROM wp_waypoints WHERE route_id=$1 AND order_index=$2`,
      [routeId, nextIndex],
    );

    res.json({
      correct: true,
      completed: false,
      next_waypoint: nextWp.rows[0],
      current_index: nextIndex,
      total: total.rows[0].cnt,
    });
  } catch (e) {
    console.error("POST /api/wp/routes/:id/answer:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Highscore einer Route ────────────────────────────────────────────────────
app.get("/api/wp/routes/:id/score", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `
      SELECT c.player_code, c.time_seconds, c.completed_at,
             RANK() OVER (ORDER BY c.time_seconds ASC) AS rank
      FROM wp_completions c
      WHERE c.route_id = $1
      ORDER BY c.time_seconds ASC
      LIMIT 20
    `,
      [+req.params.id],
    );
    res.json(rows);
  } catch (e) {
    console.error("GET /api/wp/routes/:id/score:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Meine Routen + Fortschritt ───────────────────────────────────────────────
app.get("/api/wp/my", async (req, res) => {
  const { code, token } = req.query;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });
  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code=$1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token)) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    const created = await pool.query(
      `SELECT r.*, COUNT(w.id)::int AS waypoint_count,
              COUNT(DISTINCT c.player_code)::int AS completion_count
       FROM wp_routes r
       LEFT JOIN wp_waypoints w ON w.route_id=r.id
       LEFT JOIN wp_completions c ON c.route_id=r.id
       WHERE r.code=$1 GROUP BY r.id ORDER BY r.created_at DESC`,
      [code],
    );
    const completions = await pool.query(
      `SELECT c.*, r.name AS route_name, r.difficulty,
              (SELECT COUNT(*)::int FROM wp_waypoints WHERE route_id=r.id) AS waypoint_count
       FROM wp_completions c JOIN wp_routes r ON r.id=c.route_id
       WHERE c.player_code=$1 ORDER BY c.completed_at DESC`,
      [code],
    );
    res.json({ created: created.rows, completions: completions.rows });
  } catch (e) {
    console.error("GET /api/wp/my:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Route erstellen ──────────────────────────────────────────────────────────
app.post("/api/wp/routes", async (req, res) => {
  const { code, token, name, description, difficulty } = req.body;
  if (!code || !token || !name)
    return res.status(400).json({ error: "code, token, name erforderlich" });
  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code=$1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token)) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    const { rows } = await pool.query(
      `INSERT INTO wp_routes (code, name, description, difficulty)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [
        code,
        name.slice(0, 80),
        description?.slice(0, 300) || null,
        Math.min(5, Math.max(1, +difficulty || 1)),
      ],
    );
    res.json({ success: true, route: rows[0] });
  } catch (e) {
    console.error("POST /api/wp/routes:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── WayPoint hinzufügen ──────────────────────────────────────────────────────
app.post("/api/wp/routes/:id/waypoints", async (req, res) => {
  const {
    code,
    token,
    lat,
    lng,
    question,
    question_type = "multiple_choice",
    option_a,
    option_b,
    option_c,
    correct_option,
    correct_text,
  } = req.body;
  const routeId = +req.params.id;

  if (!code || !token || !lat || !lng || !question) {
    return res.status(400).json({ error: "Grunddaten erforderlich" });
  }
  if (!["multiple_choice", "freitext"].includes(question_type)) {
    return res.status(400).json({ error: "Ungültiger Fragetyp" });
  }
  if (question_type === "multiple_choice") {
    if (!option_a || !option_b || !option_c || !correct_option) {
      return res
        .status(400)
        .json({ error: "Alle 3 Optionen + richtige Antwort erforderlich" });
    }
    if (!["a", "b", "c"].includes(correct_option)) {
      return res
        .status(400)
        .json({ error: "correct_option muss a, b oder c sein" });
    }
  } else if (question_type === "freitext") {
    if (!correct_text || !correct_text.trim()) {
      return res
        .status(400)
        .json({ error: "Richtige Antwort (Freitext) erforderlich" });
    }
  }

  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code=$1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token)) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }

    const owns = await pool.query(
      "SELECT id FROM wp_routes WHERE id=$1 AND code=$2 AND published=false",
      [routeId, code],
    );
    if (!owns.rows.length) {
      return res
        .status(403)
        .json({ error: "Route nicht gefunden oder bereits veröffentlicht" });
    }

    const cnt = await pool.query(
      "SELECT COUNT(*)::int AS n FROM wp_waypoints WHERE route_id=$1",
      [routeId],
    );
    const { rows } = await pool.query(
      `INSERT INTO wp_waypoints
         (route_id, order_index, lat, lng, question, question_type, option_a, option_b, option_c, correct_option, correct_text)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, order_index`,
      [
        routeId,
        cnt.rows[0].n,
        lat,
        lng,
        question.slice(0, 300),
        question_type,
        question_type === "multiple_choice" ? option_a.slice(0, 120) : null,
        question_type === "multiple_choice" ? option_b.slice(0, 120) : null,
        question_type === "multiple_choice" ? option_c.slice(0, 120) : null,
        question_type === "multiple_choice" ? correct_option : null,
        question_type === "freitext" ? correct_text.trim().slice(0, 200) : null,
      ],
    );
    res.json({ success: true, waypoint: rows[0] });
  } catch (e) {
    console.error("POST /api/wp/routes/:id/waypoints:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Route veröffentlichen ────────────────────────────────────────────────────
app.post("/api/wp/routes/:id/publish", async (req, res) => {
  const { code, token } = req.body;
  const routeId = +req.params.id;
  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code=$1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token)) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    // Mindestens 2 WayPoints erforderlich
    const cnt = await pool.query(
      "SELECT COUNT(*)::int AS n FROM wp_waypoints WHERE route_id=$1",
      [routeId],
    );
    if (cnt.rows[0].n < 2)
      return res
        .status(400)
        .json({ error: "Mindestens 2 WayPoints erforderlich" });

    await pool.query(
      "UPDATE wp_routes SET published=true WHERE id=$1 AND code=$2",
      [routeId, code],
    );
    console.log(`🗺️ WayPoint-Route veröffentlicht: ${routeId} von ${code}`);
    res.json({ success: true });
  } catch (e) {
    console.error("POST /api/wp/routes/:id/publish:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Route löschen ────────────────────────────────────────────────────────────
app.delete("/api/wp/routes/:id", async (req, res) => {
  const { code, token } = req.body;
  const routeId = +req.params.id;
  try {
    const auth = await pool.query(
      "SELECT token FROM profiles WHERE code=$1 AND token IS NOT NULL",
      [code],
    );
    if (!auth.rows.length || !auth.rows.some((r) => r.token === token)) {
      return res.status(403).json({ error: "Ungültiger Token" });
    }
    await pool.query("DELETE FROM wp_routes WHERE id=$1 AND code=$2", [
      routeId,
      code,
    ]);
    res.json({ success: true });
  } catch (e) {
    console.error("DELETE /api/wp/routes/:id:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// LIVE SPOTS
// Mobile Profil-Spots – Creator setzt Standort manuell, Follower bekommen
// Push wenn Creator innerhalb 10km online geht.
// ══════════════════════════════════════════════════════════════════════════════

function liveHaversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371,
    dLat = ((lat2 - lat1) * Math.PI) / 180,
    dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Positive Treffer kurz zwischenspeichern: spart bei jedem Aufruf eine Datenbank-Runde.
// (Ein geändertes/gelöschtes Token gilt dadurch höchstens 30 s weiter.)
const AUTH_TTL_MS = 30000;
const authCache = new Map();
async function authCheck(code, token) {
  if (!code || !token) return false;
  const key = String(code) + "\u0000" + String(token);
  const hit = authCache.get(key);
  if (hit && hit > Date.now()) return true;
  const r = await pool.query(
    "SELECT token FROM profiles WHERE code=$1 AND token IS NOT NULL",
    [code],
  );
  const ok = !!(r.rows.length && r.rows.some((row) => row.token === token));
  if (ok) {
    if (authCache.size > 5000) {
      const now = Date.now();
      for (const [k, v] of authCache) if (v <= now) authCache.delete(k);
      if (authCache.size > 5000) authCache.clear();
    }
    authCache.set(key, Date.now() + AUTH_TTL_MS);
  }
  return ok;
}

// ══════════════════════════════════════════════════════════════════════════════
// PRIVATSPHÄRE BEIM TREFFEN – genauer Standort nur für Berechtigte
// Alle anderen (Gäste, Profile ohne Check-in/Favorit, nicht Angemeldete) sehen nur einen
// ungefähren Bereich: fester Versatz pro Spot (kein Mitteln über mehrere Abrufe möglich),
// der echte Punkt liegt IM Kreis, aber nie in der Mitte.
// Genau sehen: Besitzer · Profile (keine Gäste), die den Spot als Favorit haben ·
// beide Teilnehmer eines Treffens, sobald BEIDE eingecheckt sind (bis 6 h nach Zeitfenster-Ende).
// ══════════════════════════════════════════════════════════════════════════════
const SP_FUZZ_R = 500; // Meter – wie bei Live Spots
const SP_FUZZ_SECRET = process.env.FUZZ_SECRET || process.env.ADMIN_KEY || "spotme-loc";
const SP_CHECKIN_RADIUS_M = 100;
const SP_REVEAL_GRACE_MS = 6 * 60 * 60 * 1000;
function spFuzz(id, lat, lng) {
  const h = require("crypto").createHmac("sha256", SP_FUZZ_SECRET).update("loc:" + id).digest();
  const ang = (h.readUInt32BE(0) / 0xffffffff) * 2 * Math.PI;
  const d = (0.3 + 0.45 * (h.readUInt32BE(4) / 0xffffffff)) * SP_FUZZ_R;
  const dLat = (d * Math.cos(ang)) / 111320;
  const dLng = (d * Math.sin(ang)) / (111320 * Math.max(0.05, Math.cos((+lat * Math.PI) / 180)));
  const r5 = (x) => Math.round(x * 1e5) / 1e5;
  return { lat: r5(+lat + dLat), lng: r5(+lng + dLng) };
}
// Geprüfter Betrachter (Code + Token) oder null
async function spViewer(code, token) {
  try { return (await authCheck(String(code || ""), String(token || ""))) ? String(code) : null; } catch { return null; }
}
// Menge der Spot-IDs (als Text), deren genauen Ort dieser geprüfte Betrachter sehen darf
async function spExactIds(viewer) {
  const out = new Set();
  if (!viewer) return out;
  try {
    const own = await pool.query("SELECT id FROM user_spots WHERE code = $1", [viewer]);
    own.rows.forEach((r) => out.add(String(r.id)));
    const g = await pool.query("SELECT guest FROM profiles WHERE code = $1 AND spot = 'caching' LIMIT 1", [viewer]);
    const isGuest = !g.rows.length || !!g.rows[0].guest;
    if (!isGuest) {
      const fav = await pool.query("SELECT spot_id FROM spot_favorites WHERE code = $1", [viewer]);
      fav.rows.forEach((r) => out.add(String(r.spot_id)));
      const inv = await pool.query(
        `SELECT spot_id FROM spot_cache_invites
         WHERE (from_code = $1 OR to_code = $1) AND status = 'completed' AND time_end + $2 >= $3`,
        [viewer, SP_REVEAL_GRACE_MS, Date.now()],
      );
      inv.rows.forEach((r) => out.add(String(r.spot_id)));
    }
  } catch (e) { console.error("spExactIds:", e.message); }
  return out;
}
// Zeile maskieren (lat/lng ersetzen), außer die ID ist freigegeben
function spMask(row, exact, id) {
  const key = String(id != null ? id : row.id);
  if (exact && exact.has(key)) { row.location_hidden = false; return row; }
  if (row.lat != null && row.lng != null && isFinite(+row.lat) && isFinite(+row.lng)) {
    const f = spFuzz(key, row.lat, row.lng);
    row.lat = f.lat; row.lng = f.lng;
  }
  row.location_hidden = true;
  row.approx_radius_m = SP_FUZZ_R;
  return row;
}
function spDistM(lat1, lng1, lat2, lng2) { return liveHaversineKm(+lat1, +lng1, +lat2, +lng2) * 1000; }
// Einladungen, deren Zeitfenster ohne Check-in beider Seiten vorbei ist, bei beiden löschen
async function purgeMissedInvites(code) {
  try {
    const now = Date.now();
    const q = code
      ? ["DELETE FROM spot_cache_invites WHERE (from_code = $1 OR to_code = $1) AND time_end < $2 AND status IN ('pending','accepted','cancelled')", [code, now]]
      : ["DELETE FROM spot_cache_invites WHERE time_end < $1 AND status IN ('pending','accepted','cancelled')", [now]];
    const r = await pool.query(q[0], q[1]);
    if (r.rowCount > 0 && !code) console.log(`🧹 ${r.rowCount} nicht eingecheckte Einladungen storniert & gelöscht`);
  } catch (e) { console.error("purgeMissedInvites:", e.message); }
}
// Nähe-Abfragen je Einladung begrenzen (verhindert Abtasten des Standorts)
const nearHits = new Map();
function nearAllowed(key) {
  const now = Date.now(), h = nearHits.get(key) || [];
  const rec = h.filter((t) => now - t < 3600e3);
  if (rec.length >= 60) { nearHits.set(key, rec); return false; }
  rec.push(now); nearHits.set(key, rec);
  if (nearHits.size > 5000) nearHits.clear();
  return true;
}

// ── Live-Events (Tickets / Teilnehmerlimit) – überschreibt die Live-Routen darunter ──
// Teilen-Link mit Vorschaubild (/s/<Handle>, /s/<Handle>/card.png)
require("./share-card")(app, { pool, decrypt, handleRe: MSGR_HANDLE_RE });

const notify = require("./notify-prefs")(pool);
notify.ensureSchema().catch((e) => console.error("notify Schema:", e.message));
notify.mount(app, { authCheck, decrypt, sendPush: (c, t, b, u) => sendPushToCode(c, t, b, u) });
const liveEvents = require("./live-events")(app, { pool, authCheck, decrypt, webpush, notify, spExactIds, spMask });

// ── Live Spot erstellen ──────────────────────────────────────────────────────
app.post("/api/live-spots", async (req, res) => {
  const { code, token, name, description, category, avatar } = req.body;
  if (!code || !token || !name)
    return res.status(400).json({ error: "code, token, name erforderlich" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    const lsToken = crypto.randomBytes(16).toString("hex");
    const { rows } = await pool.query(
      `INSERT INTO live_spots (token, creator_code, name, description, category, avatar)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [
        lsToken,
        code,
        name.slice(0, 80),
        description?.slice(0, 300) || null,
        category || null,
        avatar || null,
      ],
    );
    console.log(`📡 Live Spot erstellt: "${name}" von ${code}`);
    res.json({ success: true, spot: rows[0] });
  } catch (e) {
    console.error("POST /api/live-spots:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Alle online Live Spots (für Karte) ──────────────────────────────────────
app.get("/api/live-spots", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, token, name, description, category, avatar,
              status, lat, lng, location_note, stream_url, follower_count, updated_at
       FROM live_spots WHERE status = 'online' ORDER BY updated_at DESC`,
    );
    res.json(rows);
  } catch (e) {
    console.error("GET /api/live-spots:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Meine Live Spots ─────────────────────────────────────────────────────────
// MUSS vor /:id stehen!
app.get("/api/live-spots/mine", async (req, res) => {
  const { code, token } = req.query;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    const { rows } = await pool.query(
      "SELECT * FROM live_spots WHERE creator_code=$1 ORDER BY created_at DESC",
      [code],
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Live Spots denen ich folge ───────────────────────────────────────────────
app.get("/api/live-spots/following", async (req, res) => {
  const { code, token } = req.query;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    const { rows } = await pool.query(
      `SELECT ls.* FROM live_spots ls
       INNER JOIN live_followers lf ON lf.live_spot_id = ls.id
       WHERE lf.follower_code = $1 ORDER BY ls.status DESC, ls.updated_at DESC`,
      [code],
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Einzelner Live Spot (öffentlich) ────────────────────────────────────────
app.get("/api/live-spots/:id", async (req, res) => {
  try {
    const col = isNaN(req.params.id) ? "token" : "id";
    const { rows } = await pool.query(
      `SELECT id, token, name, description, category, avatar,
              status, lat, lng, location_note, stream_url, follower_count, updated_at
       FROM live_spots WHERE ${col}=$1`,
      [req.params.id],
    );
    if (!rows.length)
      return res.status(404).json({ error: "Live Spot nicht gefunden" });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Live gehen (Standort setzen + online schalten) ───────────────────────────
app.post("/api/live-spots/:id/golive", async (req, res) => {
  const { code, token, lat, lng, location_note, stream_url } = req.body;
  if (!code || !token || lat == null || lng == null)
    return res
      .status(400)
      .json({ error: "code, token, lat, lng erforderlich" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });

    // stream_url validieren wenn angegeben (muss .m3u8 sein)
    let cleanStreamUrl = null;
    if (stream_url && stream_url.trim()) {
      const url = stream_url.trim();
      if (!url.includes(".m3u8") && !url.includes("m3u8")) {
        return res
          .status(400)
          .json({ error: "Stream-URL muss eine HLS .m3u8 URL sein" });
      }
      cleanStreamUrl = url;
    }

    const result = await pool.query(
      `UPDATE live_spots SET status='online', lat=$1, lng=$2,
       location_note=$3, stream_url=$4, updated_at=NOW()
       WHERE id=$5 AND creator_code=$6 RETURNING *`,
      [lat, lng, location_note || null, cleanStreamUrl, req.params.id, code],
    );
    if (!result.rowCount)
      return res.status(404).json({ error: "Live Spot nicht gefunden" });

    const spot = result.rows[0];
    console.log(
      `📡 Live Spot online: "${spot.name}" @ ${lat.toFixed(4)},${lng.toFixed(4)}`,
    );

    // Push an Follower innerhalb 10km (fire-and-forget)
    sendLivePush(spot).catch(console.error);

    res.json({ success: true, spot });
  } catch (e) {
    console.error("POST /api/live-spots/:id/golive:", e.message);
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Offline gehen ─────────────────────────────────────────────────────────────
app.post("/api/live-spots/:id/gooffline", async (req, res) => {
  const { code, token } = req.body;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    await pool.query(
      `UPDATE live_spots SET status='offline', stream_url=NULL, updated_at=NOW()
       WHERE id=$1 AND creator_code=$2`,
      [req.params.id, code],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Live Spot Profil bearbeiten ──────────────────────────────────────────────
app.put("/api/live-spots/:id", async (req, res) => {
  const { code, token, name, description, category, avatar } = req.body;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    await pool.query(
      `UPDATE live_spots SET name=$1, description=$2, category=$3, avatar=$4, updated_at=NOW()
       WHERE id=$5 AND creator_code=$6`,
      [
        name?.slice(0, 80),
        description?.slice(0, 300) || null,
        category || null,
        avatar || null,
        req.params.id,
        code,
      ],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Folgen ────────────────────────────────────────────────────────────────────
app.post("/api/live-spots/:id/follow", async (req, res) => {
  const { code, token } = req.body;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    await pool.query(
      `INSERT INTO live_followers (live_spot_id, follower_code) VALUES ($1,$2)
       ON CONFLICT DO NOTHING`,
      [req.params.id, code],
    );
    await pool.query(
      "UPDATE live_spots SET follower_count = (SELECT COUNT(*) FROM live_followers WHERE live_spot_id=$1) WHERE id=$1",
      [req.params.id],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Entfolgen ────────────────────────────────────────────────────────────────
app.delete("/api/live-spots/:id/follow", async (req, res) => {
  const { code, token } = req.body;
  if (!code || !token)
    return res.status(400).json({ error: "code + token erforderlich" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    await pool.query(
      "DELETE FROM live_followers WHERE live_spot_id=$1 AND follower_code=$2",
      [req.params.id, code],
    );
    await pool.query(
      "UPDATE live_spots SET follower_count = (SELECT COUNT(*) FROM live_followers WHERE live_spot_id=$1) WHERE id=$1",
      [req.params.id],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// ── Letzten Standort eines Nutzers aktualisieren (für 10km Push-Filter) ─────
app.post("/api/location/update", async (req, res) => {
  const { code, token, lat, lng } = req.body;
  if (!code || !token || lat == null || lng == null)
    return res.status(400).json({ error: "Pflichtfelder fehlen" });
  try {
    if (!(await authCheck(code, token)))
      return res.status(403).json({ error: "Ungültiger Token" });
    // Datenschutz: nur eine grobe Position (auf ~1 km gerundet) – reicht für den 10-km-Hinweis-Filter
    const la = Number(lat), ln = Number(lng);
    if (!isFinite(la) || !isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180)
      return res.status(400).json({ error: "Ungültige Position" });
    await pool.query(
      "UPDATE profiles SET last_lat=$1, last_lng=$2, last_visit=$3 WHERE code=$4",
      [Math.round(la * 100) / 100, Math.round(ln * 100) / 100, Date.now(), code],
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: "Datenbankfehler" });
  }
});

// Push an Follower innerhalb 10km wenn Live Spot online geht
async function sendLivePush(spot) {
  return liveEvents.sendLivePush(spot);
}

// ══════════════════════════════════════════════════════════════════════════════
// DONATIONS
// ══════════════════════════════════════════════════════════════════════════════

app.post("/api/donate/checkout", async (req, res) => {
  const amount = parseFloat(req.body.amount);
  console.log("Empfangener Betrag:", req.body.amount, typeof req.body.amount);
  if (!amount || amount <= 0) {
    return res.status(400).json({ error: "Ungültiger Betrag" });
  }

  const reference = crypto.randomUUID();

  try {
    console.log("Starte SumUp-Request..."); // ← neu
    const r = await fetch("https://api.sumup.com/v0.1/checkouts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.SUMUP_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        checkout_reference: reference,
        amount: amount,
        currency: "EUR",
        merchant_code: process.env.SUMUP_MERCHANT_CODE,
        description: "SpotMe Caching · Spende",
        return_url: "https://spotme-caching.github.io/?donation=danke",
        callback_url:
          "https://spotme-chat-obom.onrender.com/api/donate/callback",
        hosted_checkout: { enabled: true },
      }),
    });

    console.log("SumUp Antwort erhalten, Status:", r.status); // ← neu
    const data = await r.json();
    console.log("SumUp Antwort-Body:", JSON.stringify(data)); // ← neu

    if (!r.ok) {
      console.error("SumUp Checkout Fehler:", data);
      return res.status(502).json({ error: "SumUp nicht erreichbar" });
    }

    await pool.query(
      "INSERT INTO donations (reference, amount, status) VALUES ($1, $2, $3)",
      [reference, amount, "pending"],
    );

    res.json({ url: data.hosted_checkout_url });
  } catch (err) {
    console.error("Checkout-Fehler:", err.message, err.stack); // ← erweitert
    res.status(500).json({ error: "Server-Fehler" });
  }
});

app.post("/api/donate/callback", async (req, res) => {
  const { checkout_reference, status } = req.body;
  if (checkout_reference && status) {
    await pool.query("UPDATE donations SET status = $1 WHERE reference = $2", [
      status === "PAID" ? "completed" : "failed",
      checkout_reference,
    ]);
  }
  res.sendStatus(200);
});

// ══════════════════════════════════════════════════════════════════════════════
// PING & START
// ══════════════════════════════════════════════════════════════════════════════

app.all("/ping", (req, res) => res.status(204).end());
app.all("/api/ping", (req, res) => res.status(204).end());
app.get("/", (req, res) => res.send("SpotMe PG-Server läuft ✅"));

const PORT = process.env.PORT || 3000;

initDB()
  .then(() => {
    server.listen(PORT, () => console.log(`🚀 Server läuft auf Port ${PORT}`));
  })
  .catch((e) => {
    console.error("❌ DB-Initialisierung fehlgeschlagen:", e.message);
    process.exit(1);
  });

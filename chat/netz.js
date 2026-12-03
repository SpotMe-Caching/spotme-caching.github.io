// ── WEB PUSH SETUP ────────────────────────────────────────────────────────
// Fehlte bisher komplett im Chat-Frontend (Auskopplung vom Root-Chat).
// WICHTIG: subscribe() läuft über die /chat/sw.js Registrierung –
// eine alte Subscription der Root-App wirkt hier NICHT, weil
// Push-Events immer an die SW-Registrierung gehen, die subscribed hat.
async function initPushNotifications() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    console.warn('[Push] Nicht unterstützt in diesem Browser');
    return;
  }
  if (!CODE) return;

  try {
    const reg = await navigator.serviceWorker.ready; // wartet auf /chat/sw.js

    // Bereits subscribed? Dann nur sicherstellen, dass Server sie kennt.
    let sub = await reg.pushManager.getSubscription();

    if (!sub) {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        console.warn('[Push] Berechtigung verweigert');
        return;
      }

      const keyRes = await fetch(`${API}/push/vapid-public-key`);
      const { publicKey } = await keyRes.json();
      if (!publicKey) {
        console.warn('[Push] Kein VAPID Public Key vom Server');
        return;
      }

      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
    }

    // Subscription beim Server hinterlegen (idempotent, überschreibt alte)
    await fetch(`${API}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: CODE, token: TOKEN, subscription: sub })
    });

    console.log('[Push] Subscription aktiv für', CODE);
  } catch (err) {
    console.error('[Push] Setup fehlgeschlagen:', err);
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map(c => c.charCodeAt(0)));
}

// ── WEBRTC / P2P SETUP ────────────────────────────────────────────────────
async function initWebRTC() {
  console.log('[WebRTC] initWebRTC called');

  if (!window.Peer) {
    console.error('[WebRTC] PeerJS not loaded!');
    return;
  }
  if (!window.SpotMeWebRTC) {
    console.error('[WebRTC] SpotMeWebRTC class not found!');
    return;
  }

  console.log('[WebRTC] Instantiated with User:', PROFILE?.name || CODE);

  webrtc = new window.SpotMeWebRTC(CODE, TOKEN, PROFILE?.name || CODE);
  webrtc.acceptFrom = acceptP2PFrom; // Anfragen/pausierte/beendete Kontakte kommen nicht per P2P durch

  // ── NEU: Peer ist beim Server registriert ──
  webrtc.onPeerReady = (id) => {
    console.log('[Chat] Peer registriert beim Server, ID:', id);
  };

  webrtc.onIdTaken = () => { const b = document.getElementById('idBar'); if (b) b.classList.remove('hidden'); };
  webrtc.onIdFree = () => { const b = document.getElementById('idBar'); if (b) b.classList.add('hidden'); };

  // ── P2P Datenkanal geöffnet ──
  webrtc.onConnect = (peerId) => {
    console.log('[Chat] P2P Verbindung hergestellt mit:', peerId);
    isP2PConnected = true;
    p2pConnectionTime = new Date();
    updateP2PUI(true, 'P2P Aktiv');
    refreshImageState();
  };

  // ── Nachricht via P2P empfangen ──
  webrtc.onMessage = async (msg) => {
    console.log('[Chat] P2P Nachricht empfangen:', msg);
    if (String(msg.text || '').startsWith(VCTRL)) { handleControl(msg.from, msg.text); return; }

    // WICHTIG: Room aus Absender-Code berechnen, nicht CURRENT_ROOM nutzen
    // (Nachricht kann ankommen, wenn Chat gar nicht geöffnet ist)
    const room = [CODE, msg.from].sort().join('-');
    if (msg.fromName) addContact(msg.from, msg.fromName);
    setMeta(msg.from, { heard: true, out: 0 });

    const msgs = await loadRoomMessages(room);

    // Duplikat-Check
    const exists = msgs.some(e =>
      e.from === msg.from &&
      e.text === msg.text &&
      Math.abs((e.ts || 0) - (msg.ts || 0)) < 5000
    );

    if (!exists) {
      msgs.push({
        from: msg.from,
        fromName: msg.fromName,
        text: msg.text,
        ts: msg.ts || Date.now()
      });
      await saveRoomMessages(room, msgs);
      playIncoming(msg.text);
    }

    // UI aktualisieren
    if (room === CURRENT_ROOM) {
      markSeen(room);
      renderMessages(true);
    }
    renderChatList();
  };

  // ── Zustellbestätigung (P2P) ── NUR "zugestellt", NIE "gelesen"/Uhrzeit
  webrtc.onAck = async (peerCode, ackTs) => {
    const room = [CODE, peerCode].sort().join('-');
    const msgs = await loadRoomMessages(room);
    const msg = msgs.find(m => m.from === CODE && m.ts === ackTs);
    if (msg && msg.status !== 'delivered') {
      msg.status = 'delivered';
      await saveRoomMessages(room, msgs);
      if (room === CURRENT_ROOM) {
        await renderMessages(); // Status-Änderung an bestehender Bubble → Full-Render
      }
    }
  };

  // ── P2P Verbindung getrennt ──
  webrtc.onDisconnect = (peerId) => {
    console.log('[Chat] P2P Verbindung getrennt:', peerId);
    isP2PConnected = false;
    p2pConnectionTime = null;
    updateP2PUI(false, 'Server-Modus');
    refreshImageState();
  };

  webrtc.onImage = (img) => { onImageReceived(img).catch(e => console.warn('[Chat] Bild speichern:', e)); };

  // ── Fehler ──
  webrtc.onError = (err) => {
    // Technische Fehler gehören ins Log, nicht in die Anzeige – der Text-Chat läuft über den Server weiter.
    // (peer-unavailable = Partner gerade nicht im Chat, völlig normal)
    console.warn('[Chat] WebRTC:', err && (err.type || err.message || err));
  };

  // ── NEU: Peer SOFORT beim Login registrieren ──
  await webrtc.register();
}


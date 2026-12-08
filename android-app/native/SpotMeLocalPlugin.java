package io.github.spotmecaching.app;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Reader;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Nähe-Raum ohne Internet: Ein Handy ist Host (kleiner TCP-Relay + NSD-Anmeldung),
 * die anderen finden es per NSD/mDNS im selben WLAN oder Hotspot (oder per IP:Port von Hand) und verbinden sich.
 * Nichts wird gespeichert, nichts geht ins Internet, nichts ist verschlüsselt.
 *
 * Protokoll: eine JSON-Zeile pro Nachricht (UTF-8, '\n' als Trenner), Feld "t":
 *   hello  (Client -> Host)  {"t":"hello","from":"Name"}
 *   m      (beide Richtungen) Client sendet {"t":"m","text":".."}; der Host setzt "from" und "ts" selbst
 *   sys    (Host -> alle)    {"t":"sys","text":"X ist beigetreten"}
 *   kicked (Host -> Client)  {"t":"kicked"} und trennt danach
 *
 * JS-Seite: Capacitor.Plugins.SpotMeLocal
 *  Methoden: startHost, stopHost, kick, startDiscovery, stopDiscovery, connect, disconnect, send, getStatus
 *  Events:   hostReady, hostFound, hostLost, connected, disconnected, peers, message
 */
@CapacitorPlugin(name = "SpotMeLocal")
public class SpotMeLocalPlugin extends Plugin {

  private static final String TYPE = "_spotme._tcp.";
  private static final int MAX_LINE = 4 * 1024; // Nachrichten sind kurz; verhindert Speicher-Missbrauch
  private static final int MAX_TEXT = 500;
  private static final int MAX_NAME = 24;
  private static final int MAX_PEERS = 20;

  private NsdManager nsd;
  private WifiManager.MulticastLock mcLock;
  private NsdManager.RegistrationListener regListener;
  private NsdManager.DiscoveryListener discListener;
  private volatile ServerSocket server;
  private volatile String hostName = "Host";
  private volatile Peer upstream; // Verbindung zum Host (Client-Modus)
  private final List<Peer> peers = new CopyOnWriteArrayList<>(); // Verbindungen zu Clients (Host-Modus)
  private final ArrayDeque<NsdServiceInfo> resolveQueue = new ArrayDeque<>();
  private boolean resolving = false;
  private final AtomicInteger nextId = new AtomicInteger(1);

  // ---------- Verbindung (eine Gegenstelle) ----------

  private class Peer {
    final int id = nextId.getAndIncrement();
    final Socket socket;
    final BufferedWriter out;
    volatile String name = null; // erst nach "hello" bekannt
    long winStart = 0;
    int winCount = 0;

    Peer(Socket s) throws IOException {
      socket = s;
      out = new BufferedWriter(new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8));
    }

    synchronized boolean send(String line) {
      try {
        out.write(line);
        out.write('\n');
        out.flush();
        return true;
      } catch (IOException e) {
        return false;
      }
    }

    void close() {
      try { socket.close(); } catch (IOException ignored) {}
    }

    /** Höchstens 10 Nachrichten in 2 Sekunden je Teilnehmer. */
    boolean allow() {
      long now = System.currentTimeMillis();
      if (now - winStart > 2000) { winStart = now; winCount = 0; }
      return ++winCount <= 10;
    }
  }

  private NsdManager nsd() {
    if (nsd == null) nsd = (NsdManager) getContext().getSystemService(Context.NSD_SERVICE);
    return nsd;
  }

  private static String clean(String s, int max) {
    if (s == null) return "";
    s = s.replaceAll("[\\p{Cntrl}]", " ").trim();
    return s.length() > max ? s.substring(0, max) : s;
  }

  /** Liest eine Zeile mit Längengrenze. null = Ende; wirft IOException bei zu langer Zeile. */
  private static String readLimited(Reader r) throws IOException {
    StringBuilder sb = new StringBuilder();
    int c;
    while ((c = r.read()) != -1) {
      if (c == '\n') return sb.toString();
      if (c == '\r') continue;
      if (sb.length() >= MAX_LINE) throw new IOException("Zeile zu lang");
      sb.append((char) c);
    }
    return sb.length() > 0 ? sb.toString() : null;
  }

  // ---------- Host ----------

  @PluginMethod
  public void startHost(PluginCall call) {
    if (server != null) { call.resolve(status()); return; }
    if (upstream != null) { call.reject("Du bist schon in einem Raum verbunden"); return; }
    String name = clean(call.getString("name", "Nähe-Raum"), MAX_NAME);
    if (name.isEmpty()) name = "Nähe-Raum";
    hostName = clean(call.getString("from", "Host"), MAX_NAME);
    if (hostName.isEmpty()) hostName = "Host";
    final ServerSocket ss;
    try {
      ss = new ServerSocket(0);
    } catch (IOException e) {
      call.reject("Server konnte nicht starten: " + e.getMessage());
      return;
    }
    server = ss;
    new Thread(() -> acceptLoop(ss), "spotme-accept").start();

    NsdServiceInfo info = new NsdServiceInfo();
    info.setServiceName(name);
    info.setServiceType(TYPE);
    info.setPort(ss.getLocalPort());
    regListener = new NsdManager.RegistrationListener() {
      @Override public void onServiceRegistered(NsdServiceInfo i) {
        JSObject o = new JSObject();
        o.put("name", i.getServiceName());
        o.put("port", ss.getLocalPort());
        notifyListeners("hostReady", o);
      }
      @Override public void onRegistrationFailed(NsdServiceInfo i, int code) {}
      @Override public void onServiceUnregistered(NsdServiceInfo i) {}
      @Override public void onUnregistrationFailed(NsdServiceInfo i, int code) {}
    };
    try {
      nsd().registerService(info, NsdManager.PROTOCOL_DNS_SD, regListener);
    } catch (Exception e) {
      // Raum läuft trotzdem (Verbindung per IP:Port von Hand möglich)
      regListener = null;
    }
    call.resolve(status());
  }

  @PluginMethod
  public void stopHost(PluginCall call) {
    stopHostInternal();
    call.resolve(status());
  }

  private void stopHostInternal() {
    if (regListener != null) {
      try { nsd().unregisterService(regListener); } catch (Exception ignored) {}
      regListener = null;
    }
    ServerSocket ss = server;
    server = null;
    if (ss != null) {
      try { ss.close(); } catch (IOException ignored) {}
    }
    for (Peer p : peers) p.close();
    peers.clear();
  }

  private void acceptLoop(ServerSocket ss) {
    while (!ss.isClosed()) {
      try {
        Socket s = ss.accept();
        if (peers.size() >= MAX_PEERS) {
          try { s.close(); } catch (IOException ignored) {}
          continue;
        }
        final Peer p = new Peer(s);
        peers.add(p);
        emitPeers();
        new Thread(() -> readLoop(p, true), "spotme-peer").start();
      } catch (IOException e) {
        break;
      }
    }
  }

  /** Teilnehmer rauswerfen (nur Host). */
  @PluginMethod
  public void kick(PluginCall call) {
    Integer id = call.getInt("id", 0);
    if (server == null) { call.reject("Nur der Host kann Teilnehmer entfernen"); return; }
    for (Peer p : peers) {
      if (id != null && p.id == id) {
        p.send("{\"t\":\"kicked\"}");
        p.close(); // readLoop räumt auf und meldet das Verlassen
        call.resolve();
        return;
      }
    }
    call.reject("Teilnehmer nicht gefunden");
  }

  // ---------- Suchen (Client) ----------

  @PluginMethod
  public void startDiscovery(PluginCall call) {
    if (discListener != null) { call.resolve(); return; }
    WifiManager wm = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
    if (wm != null && mcLock == null) {
      mcLock = wm.createMulticastLock("spotme-nsd");
      mcLock.setReferenceCounted(false);
    }
    if (mcLock != null) mcLock.acquire();

    discListener = new NsdManager.DiscoveryListener() {
      @Override public void onDiscoveryStarted(String t) {}
      @Override public void onDiscoveryStopped(String t) {}
      @Override public void onStartDiscoveryFailed(String t, int code) {}
      @Override public void onStopDiscoveryFailed(String t, int code) {}
      @Override public void onServiceFound(NsdServiceInfo info) {
        if (info.getServiceType() == null || !info.getServiceType().startsWith("_spotme._tcp")) return;
        synchronized (resolveQueue) { resolveQueue.add(info); }
        resolveNext();
      }
      @Override public void onServiceLost(NsdServiceInfo info) {
        JSObject o = new JSObject();
        o.put("name", info.getServiceName());
        notifyListeners("hostLost", o);
      }
    };
    try {
      nsd().discoverServices(TYPE, NsdManager.PROTOCOL_DNS_SD, discListener);
    } catch (Exception e) {
      discListener = null;
      call.reject("Suche fehlgeschlagen: " + e.getMessage());
      return;
    }
    call.resolve();
  }

  @PluginMethod
  public void stopDiscovery(PluginCall call) {
    stopDiscoveryInternal();
    call.resolve();
  }

  private void stopDiscoveryInternal() {
    if (discListener != null) {
      try { nsd().stopServiceDiscovery(discListener); } catch (Exception ignored) {}
      discListener = null;
    }
    if (mcLock != null && mcLock.isHeld()) mcLock.release();
    synchronized (resolveQueue) { resolveQueue.clear(); resolving = false; }
  }

  /** Android löst Dienste nur nacheinander auf, daher eine kleine Warteschlange. */
  private void resolveNext() {
    final NsdServiceInfo next;
    synchronized (resolveQueue) {
      if (resolving || resolveQueue.isEmpty()) return;
      next = resolveQueue.poll();
      resolving = true;
    }
    try {
      nsd().resolveService(next, new NsdManager.ResolveListener() {
        @Override public void onServiceResolved(NsdServiceInfo info) {
          if (info.getHost() != null) {
            JSObject o = new JSObject();
            o.put("name", info.getServiceName());
            o.put("host", info.getHost().getHostAddress());
            o.put("port", info.getPort());
            notifyListeners("hostFound", o);
          }
          doneResolving();
        }
        @Override public void onResolveFailed(NsdServiceInfo info, int code) { doneResolving(); }
      });
    } catch (Exception e) {
      doneResolving();
    }
  }

  private void doneResolving() {
    synchronized (resolveQueue) { resolving = false; }
    resolveNext();
  }

  // ---------- Verbinden / Senden ----------

  /** Das WLAN-Netz (auch ohne Internet), damit die Verbindung nicht über Mobilfunk versucht wird. */
  private Network wifiNetwork() {
    try {
      ConnectivityManager cm = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
      if (cm == null) return null;
      for (Network n : cm.getAllNetworks()) {
        NetworkCapabilities c = cm.getNetworkCapabilities(n);
        if (c != null && c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return n;
      }
    } catch (Exception ignored) {}
    return null;
  }

  @PluginMethod
  public void connect(final PluginCall call) {
    final String host = call.getString("host", "");
    final Integer port = call.getInt("port", 0);
    final String name = clean(call.getString("name", "Gast"), MAX_NAME);
    if (host.isEmpty() || port == null || port <= 0 || port > 65535) { call.reject("host/port fehlen"); return; }
    if (server != null) { call.reject("Du hostest gerade einen Raum"); return; }
    new Thread(() -> {
      Peer p;
      try {
        Network wifi = wifiNetwork();
        Socket s = wifi != null ? wifi.getSocketFactory().createSocket() : new Socket();
        s.connect(new InetSocketAddress(host, port), 5000);
        p = new Peer(s);
        if (upstream != null) upstream.close();
        upstream = p;
        p.send("{\"t\":\"hello\",\"from\":" + JSONObject.quote(name.isEmpty() ? "Gast" : name) + "}");
        notifyListeners("connected", new JSObject());
        call.resolve(status());
      } catch (IOException e) {
        call.reject("Verbindung fehlgeschlagen: " + e.getMessage());
        return;
      }
      readLoop(p, false);
    }, "spotme-connect").start();
  }

  @PluginMethod
  public void disconnect(PluginCall call) {
    Peer u = upstream;
    if (u != null) u.close();
    call.resolve(status());
  }

  @PluginMethod
  public void send(PluginCall call) {
    String text = clean(call.getString("text", ""), MAX_TEXT);
    if (text.isEmpty()) { call.reject("Text fehlt"); return; }
    if (server != null) {
      // Host: eigene Nachricht an alle
      String line = msgLine(hostName, text);
      for (Peer p : peers) p.send(line);
      call.resolve();
    } else if (upstream != null) {
      JSObject o = new JSObject();
      o.put("t", "m");
      o.put("text", text);
      if (upstream.send(o.toString())) call.resolve(); else call.reject("Nicht verbunden");
    } else {
      call.reject("Nicht verbunden");
    }
  }

  @PluginMethod
  public void getStatus(PluginCall call) { call.resolve(status()); }

  // ---------- Lesen / Weiterleiten ----------

  private static String msgLine(String from, String text) {
    JSObject o = new JSObject();
    o.put("t", "m");
    o.put("from", from);
    o.put("text", text);
    o.put("ts", System.currentTimeMillis());
    return o.toString(); // kompaktes JSON, Zeilenumbrüche sind escaped
  }

  private static String sysLine(String text) {
    JSObject o = new JSObject();
    o.put("t", "sys");
    o.put("text", text);
    o.put("ts", System.currentTimeMillis());
    return o.toString();
  }

  private void broadcast(String line, Peer except) {
    for (Peer p : peers) if (p != except) p.send(line);
  }

  private void readLoop(Peer p, boolean asHost) {
    try {
      Reader r = new InputStreamReader(p.socket.getInputStream(), StandardCharsets.UTF_8);
      String line;
      while ((line = readLimited(r)) != null) {
        if (line.isEmpty()) continue;
        if (asHost) handleHostLine(p, line); else emitMessage(line);
      }
    } catch (IOException ignored) {
    } finally {
      p.close();
      if (asHost) {
        peers.remove(p);
        if (p.name != null) {
          String l = sysLine(p.name + " hat den Raum verlassen");
          broadcast(l, p);
          emitMessage(l);
        }
        emitPeers();
      } else {
        if (upstream == p) upstream = null;
        notifyListeners("disconnected", new JSObject());
      }
    }
  }

  /** Host: Zeile eines Teilnehmers prüfen. Absender-Name und Zeit setzt immer der Host (keine Fälschung). */
  private void handleHostLine(Peer p, String line) {
    JSONObject in;
    try { in = new JSONObject(line); } catch (Exception e) { return; }
    String t = in.optString("t", "m");
    if ("hello".equals(t)) {
      if (p.name != null) return;
      String n = clean(in.optString("from", "Gast"), MAX_NAME);
      p.name = n.isEmpty() ? "Gast" : n;
      String l = sysLine(p.name + " ist beigetreten");
      broadcast(l, null);
      emitMessage(l);
      emitPeers();
    } else if ("m".equals(t)) {
      if (p.name == null || !p.allow()) return;
      String text = clean(in.optString("text", ""), MAX_TEXT);
      if (text.isEmpty()) return;
      String out = msgLine(p.name, text);
      broadcast(out, p);
      emitMessage(out);
    }
  }

  private void emitMessage(String line) {
    try {
      notifyListeners("message", new JSObject(line));
    } catch (Exception ignored) {}
  }

  private void emitPeers() {
    JSObject o = new JSObject();
    JSONArray arr = new JSONArray();
    for (Peer p : peers) {
      if (p.name == null) continue;
      JSObject e = new JSObject();
      e.put("id", p.id);
      e.put("name", p.name);
      arr.put(e);
    }
    o.put("count", arr.length());
    o.put("list", arr);
    notifyListeners("peers", o);
  }

  /** Eigene IPv4-Adressen im lokalen Netz (für die Eingabe von Hand, z. B. im eigenen Hotspot). */
  private JSONArray localIps() {
    JSONArray arr = new JSONArray();
    try {
      Enumeration<NetworkInterface> en = NetworkInterface.getNetworkInterfaces();
      for (NetworkInterface ni : Collections.list(en)) {
        if (!ni.isUp() || ni.isLoopback()) continue;
        for (InetAddress a : Collections.list(ni.getInetAddresses())) {
          if (a instanceof Inet4Address && a.isSiteLocalAddress()) arr.put(a.getHostAddress());
        }
      }
    } catch (Exception ignored) {}
    return arr;
  }

  private JSObject status() {
    JSObject o = new JSObject();
    ServerSocket ss = server;
    o.put("hosting", ss != null);
    o.put("port", ss != null ? ss.getLocalPort() : 0);
    o.put("ips", localIps());
    o.put("connected", upstream != null);
    o.put("peers", peers.size());
    o.put("discovering", discListener != null);
    return o;
  }

  @Override
  protected void handleOnDestroy() {
    stopDiscoveryInternal();
    stopHostInternal();
    Peer u = upstream;
    if (u != null) u.close();
  }
}

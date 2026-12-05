// 🎁 Song schenken – ein Song-Link (nur die ID) geht als Steuer-Nachricht 🔏G an einen EinStern-Freund (✦).
// Empfänger sieht eine Karte im Chat; der Player lädt erst nach Tipp in einem eigenen Fenster (nie im Chatverlauf).
const GF_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
function gfAlbum() { // Songs aus "Mein Album" (nur lokal gespeichert)
  try {
    const o = JSON.parse(localStorage.getItem('sm_chat_meinalbum') || 'null') || {}, ids = o.ids || {}, out = [];
    Object.keys(ids).forEach(n => { const m = String(ids[n] || '').match(GF_UUID); if (m) out.push({ n: +n, id: m[0], title: String((o.t || 'Mein Album') + ' – Teil ' + n).slice(0, 60) }); });
    return out.sort((a, b) => a.n - b.n);
  } catch (e) { return []; }
}
function gfOpenSend() {
  const mt = metaOf(PARTNER_CODE);
  if (!PARTNER_CODE || !mt.ver) { toastMsg('Songs kannst du nur EinStern-Freunden (✦) schenken.'); return; }
  const list = gfAlbum();
  document.getElementById('gfTo').textContent = PARTNER_NAME || fmtId(PARTNER_CODE);
  document.getElementById('gfPick').innerHTML = list.length ? '<small>Aus deinem Album:</small>' + list.map(s => `<button type="button" class="ghost-btn gf-pick" data-gf="${s.id}" data-t="${escapeHtml(s.title)}">🎵 ${escapeHtml(s.title)}</button>`).join('') : '';
  document.getElementById('gfLink').value = ''; document.getElementById('gfTitle').value = ''; document.getElementById('gfErr').textContent = '';
  document.getElementById('giftLayer').classList.remove('hidden');
}
function gfClose() { document.getElementById('giftLayer').classList.add('hidden'); }
function gfPick(el) { document.getElementById('gfLink').value = el.dataset.gf; document.getElementById('gfTitle').value = el.dataset.t || ''; }
async function gfSend() {
  const err = document.getElementById('gfErr'), raw = document.getElementById('gfLink').value;
  err.textContent = SunoId.short(raw) && !SunoId.find(raw) ? 'Link wird geprüft …' : '';
  const id = await SunoId.resolve(raw);
  const title = document.getElementById('gfTitle').value.replace(/[\r\n|]/g, ' ').trim().slice(0, 60);
  if (!id) { err.textContent = 'Keine Song-ID gefunden. Kopiere in Suno „Teilen → Link kopieren“ und füge den Link hier ein.'; return; }
  if (!metaOf(PARTNER_CODE).ver) { err.textContent = 'Nur für EinStern-Freunde (✦).'; return; }
  err.textContent = '';
  const ok = await sendCtrl(PARTNER_CODE, `${VCTRL}G|${verRid()}|${id.toLowerCase()}|${title || 'Ein Song für dich'}`);
  if (ok) { gfClose(); toastMsg('🎁 Song an ' + (PARTNER_NAME || '') + ' geschickt'); } else err.textContent = 'Nicht gesendet – bitte später erneut versuchen.';
}
// Empfang (aus handleControl)
function gfReceive(from, id, body) {
  const m = String(body || '').match(/^([0-9a-f-]{36})\|([\s\S]*)$/i);
  if (!m || !GF_UUID.test(m[1]) || !metaOf(from).ver) return;
  const list = (metaOf(from).gf || []).filter(x => x.song !== m[1].toLowerCase());
  list.push({ id, song: m[1].toLowerCase(), title: m[2].replace(/[\r\n]/g, ' ').trim().slice(0, 60) || 'Ein Song für dich', ts: Date.now() });
  setMeta(from, { gf: list.slice(-3) });
  playMood('question', 'in');
}
function renderGiftCard() {
  const el = document.getElementById('giftCard'); if (!el) return;
  const g = PARTNER_CODE ? (metaOf(PARTNER_CODE).gf || [])[0] : null;
  if (!g) { el.className = 'ver-card rec-card hidden'; el.innerHTML = ''; return; }
  el.className = 'ver-card rec-card gift-card';
  el.innerHTML = `<b>🎁 ${escapeHtml(PARTNER_NAME || '')} schenkt dir einen Song</b><p>„${escapeHtml(g.title)}“</p><div class="vc-btns"><button onclick="gfPlayOpen('${g.song}')">▶ Anhören</button><button class="vc-ghost" onclick="gfDismiss('${g.song}')">Entfernen</button></div>`;
}
function gfDismiss(song) { setMeta(PARTNER_CODE, { gf: (metaOf(PARTNER_CODE).gf || []).filter(x => x.song !== song) }); renderGiftCard(); renderChatList(); }
let GF_CUR = '';
function gfPlayOpen(song) {
  GF_CUR = song; const g = (metaOf(PARTNER_CODE).gf || []).find(x => x.song === song); if (!g) return;
  document.getElementById('gpTitle').textContent = g.title;
  document.getElementById('gpBox').innerHTML = '<p class="gp-note">🔒 Der Player gehört dem Song-Dienst. Erst wenn du ▶ tippst, wird <b>suno.com</b> geladen – dabei sieht der Dienst deine IP-Adresse.</p><button type="button" class="primary-btn" onclick="gfPlayLoad()">▶ Song laden</button>';
  document.getElementById('giftPlay').classList.remove('hidden');
}
function gfPlayLoad() {
  if (!GF_UUID.test(GF_CUR)) return;
  document.getElementById('gpBox').innerHTML = `<iframe title="Song" src="https://suno.com/embed/${GF_CUR}" allow="autoplay; encrypted-media" referrerpolicy="no-referrer" loading="lazy" class="gp-frame"></iframe>`;
}
function gfPlayClose() { document.getElementById('giftPlay').classList.add('hidden'); document.getElementById('gpBox').innerHTML = ''; }
document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('.gf-pick'); if (b) gfPick(b); });

"use strict";
/* Anki Lite – Lern-App
 * - Lädt die verschlüsselten Karten (data.json) und entschlüsselt sie mit deinem Master-Passwort
 * - Hauptseite mit allen Decks, Lernen mit vereinfachtem Anki-Algorithmus (SM-2)
 * - Lernstand bleibt lokal auf diesem Gerät, Apple-Pencil-Zeichenfeld, offline nutzbar */

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const DAY_START_HOUR = 4;          // wie in Anki: ein neuer Tag beginnt um 4 Uhr
const LEARN_AHEAD = 20 * MIN;      // Lernkarten bis zu 20 min früher zeigen, wenn sonst nichts da ist

const KEY_STATE = "ankiLite.state.v1";
const KEY_SETTINGS = "ankiLite.settings.v1";
const KEY_NEWCOUNT = "ankiLite.newCount.v2";      // neue Karten heute, pro Deck
const KEY_CRYPTO = "ankiLite.key.v1";
const CACHE = "anki-lite-v3";      // gleicher Name wie im Service Worker
const KEY_PENDING = "ankiLite.pending.v1";   // Bewertungen, die noch hochgeladen werden müssen
const KEY_SENT = "ankiLite.sent.v1";         // hochgeladen, aber noch nicht in Anki bestätigt
const KEY_NOTES = "ankiLite.notes.v1";       // am Gerät erstellte Karten, die noch hochgeladen werden müssen
const KEY_GEMINI = "ankiLite.gemini.v1";
const GEMINI_DEFAULT_MODEL = "gemini-3.8-flash";
// Ausweich-Modelle, falls das gewählte Modell überlastet ist oder nicht existiert
const GEMINI_FALLBACKS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash"];
const KEY_DEVICE = "ankiLite.device.v1";
const KEY_GH = "ankiLite.github.v1";
const KEY_LASTUP = "ankiLite.lastUpload.v1";
const KEY_VERSION = "ankiLite.version";
const UPLOAD_DELAY = 90 * 1000;              // nach dem Lernen kurz warten (Zeit für "Rückgängig")

const $ = (id) => document.getElementById(id);

let data = { decks: [], css: {}, cards: [], exportedAt: 0 };
let envelope = null;               // verschlüsselte data.json, wie vom Server geladen
let cryptoKey = null;              // AES-Schlüssel (nur im Speicher)
let state = load(KEY_STATE, {});
let settings = Object.assign({ newPerDay: 20, revPerDay: 50, deck: "__all__", draw: false, accent: "#7c6cff", darkCards: true, anims: true }, load(KEY_SETTINGS, {}));
let view = "home";
let current = null;
let showingAnswer = false;
let undoStack = [];

/* ---------- Speicher ---------- */
function load(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; }
  catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch (e) { toast("Speichern fehlgeschlagen: " + e.message); }
}

/* ---------- Verschlüsselung (AES-256-GCM, Schlüssel per PBKDF2 aus dem Passwort) ---------- */
const b64d = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64e = (u8) => btoa(String.fromCharCode(...u8));

async function deriveRawKey(password, saltB64, iterations) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: b64d(saltB64), iterations }, base, 256);
  return new Uint8Array(bits);
}
const importAesKey = (raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

async function decryptEnvelope(key, env) {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64d(env.iv) }, key, b64d(env.ct));
  return JSON.parse(new TextDecoder().decode(plain));
}

/* Bilder liegen verschlüsselt unter m/<id>.bin (12 Byte IV + Daten) */
const mediaUrls = new Map();
function mediaUrl(id) {
  if (mediaUrls.has(id)) return mediaUrls.get(id);
  const p = (async () => {
    const res = await fetch("m/" + id + ".bin");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, cryptoKey, buf.slice(12)));
    const head = new TextDecoder().decode(plain.slice(0, 100)).trimStart();
    const type = head.startsWith("<svg") || head.startsWith("<?xml") ? "image/svg+xml" : "";
    return URL.createObjectURL(new Blob([plain], type ? { type } : {}));
  })();
  mediaUrls.set(id, p);
  p.catch(() => mediaUrls.delete(id));
  return p;
}
function hydrateImages(el) {
  el.querySelectorAll("img[data-m]").forEach(async (img) => {
    try { img.src = await mediaUrl(img.dataset.m); } catch { img.alt = "🖼️ Bild nicht verfügbar"; }
  });
}

/* ---------- Zeit ---------- */
function dayStartOf(ts) {
  const d = new Date(ts - DAY_START_HOUR * 60 * MIN);
  d.setHours(DAY_START_HOUR, 0, 0, 0);
  return d.getTime();
}
function dayKey() {
  const d = new Date(Date.now() - DAY_START_HOUR * 60 * MIN);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
/* Neue Karten heute in einem Deck (wie in Anki: Limit gilt pro Deck).
 * = was Anki am Mac heute schon eingeführt hat
 * + was hier gelernt wurde und noch nicht in Anki angekommen ist (sonst zählt es doppelt). */
const KEY_REVCOUNT = "ankiLite.revCount.v1";      // Wiederholungen heute, pro Deck

/* Zähler für heute (neue Karten bzw. Wiederholungen) in einem Deck – wie in Anki pro Deck.
 * = was Anki am Mac heute schon gemacht hat
 * + was hier gelernt wurde und noch nicht in Anki angekommen ist (sonst zählt es doppelt). */
function countToday(key, ankiCounts, deck) {
  const nc = load(key, {});
  const items = nc.day === dayKey() ? (nc.items || []) : [];
  const open = new Set(load(KEY_PENDING, []).concat(load(KEY_SENT, [])).map((r) => r.rid));
  const local = items.filter((i) => i.deck === deck && (open.has(i.rid) || !ghConfig().token)).length;
  const anki = data.introDay === dayKey() ? (ankiCounts || {})[deck] || 0 : 0;
  return anki + local;
}
function addToday(key, deck, rid) {
  const nc = load(key, {});
  const items = nc.day === dayKey() ? (nc.items || []) : [];
  items.push({ deck, rid });
  save(key, { day: dayKey(), items });
}
function removeToday(rid) {
  for (const key of [KEY_NEWCOUNT, KEY_REVCOUNT]) {
    const nc = load(key, {});
    if (nc.items) save(key, { day: nc.day, items: nc.items.filter((i) => i.rid !== rid) });
  }
}
const newToday = (deck) => countToday(KEY_NEWCOUNT, data.introduced, deck);
const revToday = (deck) => countToday(KEY_REVCOUNT, data.reviewedToday, deck);
const revLeftIn = (deck) => Math.max(0, limitsFor(deck).revPerDay - revToday(deck));

/* ---------- Tageslimits: kommen aus den Anki-Deck-Optionen (Voreinstellungen) ----------
 * In der App geänderte Limits gelten sofort hier und werden an den Mac geschickt,
 * der sie in der Anki-Voreinstellung speichert. Bis das bestätigt ist, gilt der Wert aus der App. */
const KEY_LIMIT_OV = "ankiLite.limitOverrides.v1";
const KEY_LIMIT_PENDING = "ankiLite.limitPending.v1";
function limitsFor(deck) {
  const cfgId = data.deckConf && data.deckConf[deck];
  const ov = cfgId && load(KEY_LIMIT_OV, {})[cfgId];
  if (ov) return { newPerDay: ov.new, revPerDay: ov.rev };
  const base = cfgId && data.deckConfigs && data.deckConfigs[cfgId];
  if (base) return { newPerDay: base.new, revPerDay: base.rev };
  return { newPerDay: settings.newPerDay, revPerDay: settings.revPerDay ?? 50 };
}
function setLimits(cfgId, nw, rv) {
  const deck = Object.keys(data.deckConf || {}).find((d) => data.deckConf[d] === cfgId);
  const entry = { lid: newId(), cfg: cfgId, deck, new: nw, rev: rv, ts: Date.now() };
  const ov = load(KEY_LIMIT_OV, {});
  ov[cfgId] = entry;
  save(KEY_LIMIT_OV, ov);
  save(KEY_LIMIT_PENDING, load(KEY_LIMIT_PENDING, []).filter((l) => l.cfg !== cfgId).concat([entry]));
  scheduleUpload(3000);
  refreshView();
  toast(ghConfig().token ? "Gespeichert – wird an Anki am Mac geschickt" : "Gilt nur auf diesem Gerät (für den Mac GitHub-Token eintragen)");
}
function renderLimits() {
  const cfgs = data.deckConfigs || {};
  const ids = Object.keys(cfgs);
  $("global-limits").hidden = ids.length > 0;
  $("limits-hint").textContent = ids.length
    ? "Kommt aus den Deck-Optionen in Anki am Mac. Änderungen hier gelten für alle Decks mit dieser Voreinstellung und landen auch in Anki."
    : "";
  const ov = load(KEY_LIMIT_OV, {});
  $("limits-list").innerHTML = ids.map((id) => {
    const decks = Object.keys(data.deckConf).filter((d) => data.deckConf[d] === id);
    const tops = [...new Set(decks.map((d) => d.split("::")[0]))];
    const lim = ov[id] ? { new: ov[id].new, rev: ov[id].rev } : cfgs[id];
    return `<div class="limit-row${ov[id] ? " pending" : ""}" data-cfg="${escapeAttr(id)}">
      <div class="lname">${escapeHtml(cfgs[id].name)}<span class="ldecks">${escapeHtml(tops.join(", "))}</span></div>
      <label>Neu<input type="number" min="0" max="9999" data-k="new" value="${lim.new}"></label>
      <label>Wiederh.<input type="number" min="0" max="99999" data-k="rev" value="${lim.rev}"></label>
    </div>`;
  }).join("");
}
const newLeftIn = (deck) => Math.max(0, limitsFor(deck).newPerDay - newToday(deck));

/* ---------- Statistik (gelernte Karten pro Tag auf diesem Gerät) ---------- */
const KEY_STATS = "ankiLite.stats.v1";
function bumpStats(delta) {
  const st = load(KEY_STATS, { days: {} });
  const k = dayKey();
  st.days[k] = Math.max(0, (st.days[k] || 0) + delta);
  const keys = Object.keys(st.days);
  if (keys.length > 130) keys.sort((a, b) => dayKeyTime(a) - dayKeyTime(b)).slice(0, keys.length - 120).forEach((x) => delete st.days[x]);
  save(KEY_STATS, st);
}
function dayKeyTime(k) { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d).getTime(); }
function dayKeyOffset(offset) {
  const d = new Date(Date.now() - DAY_START_HOUR * 60 * MIN);
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
function studyStats() {
  const days = load(KEY_STATS, { days: {} }).days;
  const today = days[dayKey()] || 0;
  let streak = 0;
  for (let i = today ? 0 : -1; ; i--) { if (days[dayKeyOffset(i)]) streak++; else break; }
  const week = [];
  for (let i = -6; i <= 0; i++) {
    const d = new Date(Date.now() - DAY_START_HOUR * 60 * MIN);
    d.setDate(d.getDate() + i);
    week.push({ n: days[dayKeyOffset(i)] || 0, label: d.toLocaleDateString("de-DE", { weekday: "short" }).slice(0, 2), today: i === 0 });
  }
  return { today, streak, week };
}

/* ---------- Aussehen ---------- */
function applyTheme() {
  const root = document.documentElement.style;
  const acc = settings.accent || "#7c6cff";
  root.setProperty("--accent", acc);
  const h = acc.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  root.setProperty("--accent-text", (0.299 * r + 0.587 * g + 0.114 * b) > 170 ? "#0b0f1a" : "#fff");
  document.body.classList.toggle("dark-cards", settings.darkCards !== false);
  document.querySelectorAll("#swatches .swatch").forEach((b) => b.classList.toggle("active", b.dataset.c === acc));
}
const animsOn = () => settings.anims !== false && !matchMedia("(prefers-reduced-motion: reduce)").matches;
function fmtInterval(ms) {
  if (ms < 60 * MIN) return Math.max(1, Math.round(ms / MIN)) + " min";
  if (ms < DAY) return Math.round(ms / (60 * MIN)) + " h";
  const d = ms / DAY;
  if (d < 30) return Math.round(d) + " T";
  if (d < 365) return (d / 30).toFixed(1).replace(".0", "") + " Mo";
  return (d / 365).toFixed(1).replace(".0", "") + " J";
}

/* ---------- Lernalgorithmus (vereinfachtes SM-2, ähnlich Anki) ----------
 * Lernphase (ivl = 0):  Schritte 1 min → 10 min → 1 Tag
 * Wiederholung (ivl ≥ 1): Intervall × Leichtigkeit (ease) */
function schedule(prev, rating, now = Date.now()) {
  const s = prev ? { ...prev } : { ivl: 0, ease: 2.5, step: 0, reps: 0, lapses: 0 };
  delete s.fromAnki; delete s.legacy;
  s.reps++;

  if (s.ivl < 1) {                       // neu oder in der Lernphase
    if (rating === 1) { s.step = 0; s.due = now + 1 * MIN; }
    else if (rating === 2) { s.due = now + (s.step >= 1 ? 10 : 6) * MIN; }
    else if (rating === 3) {
      if (s.step >= 1) { s.ivl = s.relearnIvl || 1; s.due = dayStartOf(now) + s.ivl * DAY; s.step = 0; delete s.relearnIvl; }
      else { s.step = 1; s.due = now + 10 * MIN; }
    } else {                             // Einfach: direkt raus aus der Lernphase
      s.ivl = Math.max(4, (s.relearnIvl || 1) + 1); s.due = dayStartOf(now) + s.ivl * DAY; s.step = 0; delete s.relearnIvl;
    }
    return s;
  }

  if (rating === 1) {                    // vergessen → nochmal kurz lernen
    s.lapses++;
    s.ease = Math.max(1.3, s.ease - 0.2);
    s.relearnIvl = Math.max(1, Math.round(s.ivl * 0.3));
    s.ivl = 0; s.step = 1; s.due = now + 10 * MIN;
    return s;
  }
  let ivl;
  if (rating === 2) { ivl = Math.max(s.ivl + 1, s.ivl * 1.2); s.ease = Math.max(1.3, s.ease - 0.15); }
  else if (rating === 3) { ivl = Math.max(s.ivl + 1, s.ivl * s.ease); }
  else { ivl = Math.max(s.ivl + 2, s.ivl * s.ease * 1.3); s.ease += 0.15; }
  s.ivl = Math.min(36500, Math.round(ivl));
  s.due = dayStartOf(now) + s.ivl * DAY;
  return s;
}

/* Lernstand mit Anki abgleichen.
 * Anki am Mac ist die Hauptquelle: Für jede Karte übernimmt die App Ankis Stand –
 * außer für Karten, deren Bewertungen von diesem Gerät noch nicht in Anki angekommen sind. */
function seedState(c, base) {
  return {
    ivl: c.ivl >= 1 ? c.ivl : 0,
    ease: c.ease || 2.5,
    step: c.ivl >= 1 ? 0 : 1,
    reps: 1, lapses: 0,
    due: c.due === 0 ? base : dayStartOf(base) + c.due * DAY,
    fromAnki: true,
  };
}

function reconcile() {
  const appliedTs = (data.applied && data.applied[deviceId()]) || 0;
  let sent = load(KEY_SENT, []);
  const before = sent.length;
  sent = sent.filter((r) => r.ts > appliedTs);       // in Anki angekommen → bestätigt
  if (sent.length !== before) save(KEY_SENT, sent);
  const busy = new Set([...load(KEY_PENDING, []), ...sent].map((r) => r.cardId));
  // Limit-Änderungen, die Anki am Mac schon gespeichert hat, gelten jetzt über die Daten vom Mac
  const ovs = load(KEY_LIMIT_OV, {});
  let ovChanged = false;
  for (const [id, o] of Object.entries(ovs)) {
    if (o.ts <= appliedTs && !load(KEY_LIMIT_PENDING, []).some((l) => l.lid === o.lid)) { delete ovs[id]; ovChanged = true; }
  }
  if (ovChanged) save(KEY_LIMIT_OV, ovs);
  const base = data.exportedAt || Date.now();

  for (const c of data.cards) {
    if (busy.has(c.id)) continue;
    const s = state[c.id];
    if (s && s.legacy) continue;                       // vor dem Sync-Update gelernt → behalten
    if (c.due == null) { if (s) delete state[c.id]; continue; }
    state[c.id] = seedState(c, base);
  }
  save(KEY_STATE, state);
}

/* Einmalig beim Update: bisher am Gerät Gelerntes behalten (Anki kennt es nicht) */
(function migrate() {
  if (load(KEY_VERSION, 0) >= 2) return;
  for (const s of Object.values(state)) {
    if (!s.fromAnki || s.reps > 1) s.legacy = true;
  }
  save(KEY_STATE, state);
  save(KEY_VERSION, 2);
})();

/* ---------- Decks & Zähler ---------- */
const deckMatches = (cardDeck, deck) => deck === "__all__" || cardDeck === deck || cardDeck.startsWith(deck + "::");
const shortName = (deck) => deck === "__all__" ? "Alle Decks" : deck.split("::").pop();

function deckStats() {
  const now = Date.now();
  const stats = { __all__: { due: 0, fresh: 0, total: 0 } };
  const per = {};                                  // je (Unter-)Deck: neu / fällige Wiederholungen / fällige Lernkarten
  for (const c of data.cards) {
    const s = state[c.id];
    const parts = c.deck.split("::");
    for (let i = 1; i <= parts.length; i++) {
      const n = parts.slice(0, i).join("::");
      if (!stats[n]) stats[n] = { due: 0, fresh: 0, total: 0 };
      stats[n].total++;
    }
    stats.__all__.total++;
    const d = per[c.deck] || (per[c.deck] = { fresh: 0, rev: 0, learn: 0 });
    if (!s) d.fresh++;
    else if (s.due <= now) { if (s.ivl >= 1) d.rev++; else d.learn++; }
  }
  // Pro Deck begrenzen (wie in Anki), dann zu den Oberdecks aufsummieren
  for (const st of Object.values(stats)) { st.newShown = 0; st.due = 0; }
  for (const [deck, d] of Object.entries(per)) {
    const newShown = Math.min(d.fresh, newLeftIn(deck));
    const dueShown = d.learn + Math.min(d.rev, revLeftIn(deck));
    for (const n of Object.keys(stats)) {
      if (deckMatches(deck, n)) { stats[n].newShown += newShown; stats[n].due += dueShown; stats[n].fresh += d.fresh; }
    }
  }
  return stats;
}

function computeQueue() {
  const now = Date.now();
  let due = null, ahead = null, firstNew = null;
  let dueCount = 0, newCount = 0, nextLater = Infinity;
  const left = {};                                   // verbleibende neue Karten je Deck
  const revDue = {};                                 // fällige Wiederholungen je Deck (werden unten begrenzt)
  for (const c of data.cards) {
    if (!deckMatches(c.deck, settings.deck)) continue;
    const s = state[c.id];
    if (!s) {
      if (!(c.deck in left)) left[c.deck] = newLeftIn(c.deck);
      if (left[c.deck] > 0) { left[c.deck]--; newCount++; if (!firstNew) firstNew = c; }
      continue;
    }
    if (s.due <= now) {
      if (s.ivl >= 1) { (revDue[c.deck] || (revDue[c.deck] = [])).push(c); continue; }
      dueCount++;                                    // Lernkarten sind nicht begrenzt (wie in Anki)
      if (!due || s.due < state[due.id].due) due = c;
    } else {
      if (s.due < nextLater) nextLater = s.due;
      if (s.ivl < 1 && s.due <= now + LEARN_AHEAD && (!ahead || s.due < state[ahead.id].due)) ahead = c;
    }
  }
  // Wiederholungen: die am längsten fälligen zuerst, höchstens so viele wie das Tageslimit erlaubt
  for (const [deck, list] of Object.entries(revDue)) {
    list.sort((a, b) => state[a.id].due - state[b.id].due);
    const allowed = list.slice(0, revLeftIn(deck));
    dueCount += allowed.length;
    for (const c of allowed) if (!due || state[c.id].due < state[due.id].due) due = c;
  }
  const next = due || firstNew || ahead;
  return { next, dueCount, newCount, nextLater };
}

/* ---------- Ansichten ---------- */
function showView(v) {
  view = v;
  const study = v === "study", home = v === "home", edit = v === "editor";
  $("home").hidden = !home;
  $("editor").hidden = !edit;
  $("stage").hidden = !study;
  $("footer").hidden = !study;
  $("btn-back").hidden = home;
  $("counts").hidden = !study;
  $("btn-draw").hidden = !study;
  $("btn-add").hidden = !home;
  pad.setVisible(study && !!settings.draw);
  if (study) render();
  else if (edit) openEditor();
  else renderHome();
  const el = study ? $("stage") : edit ? $("editor") : $("home");
  if (animsOn()) { el.classList.remove("view-in"); void el.offsetWidth; el.classList.add("view-in"); }
}

function renderHome() {
  $("title").textContent = "Anki Lite";
  const stats = deckStats();
  const all = stats.__all__;
  const ss = studyStats();
  const remaining = all.due + all.newShown;
  const pct = ss.today + remaining ? Math.round((ss.today / (ss.today + remaining)) * 100) : (ss.today ? 100 : 0);
  const C = 2 * Math.PI * 50;
  const maxWeek = Math.max(1, ...ss.week.map((w) => w.n));
  $("hero").innerHTML =
    `<div class="ring">
       <svg viewBox="0 0 120 120">
         <defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
           <stop offset="0" stop-color="var(--accent-2)"/><stop offset="1" stop-color="var(--accent)"/></linearGradient></defs>
         <circle class="track" cx="60" cy="60" r="50" fill="none" stroke-width="11"/>
         <circle class="prog" cx="60" cy="60" r="50" fill="none" stroke-width="11"
           stroke-dasharray="${C}" stroke-dashoffset="${animsOn() ? C : C * (1 - pct / 100)}" data-target="${C * (1 - pct / 100)}"/>
       </svg>
       <div class="ring-label"><b>${pct}%</b><span>heute</span></div>
     </div>
     <div class="hero-stats">
       <div class="stat"><b>${ss.today}</b><span>heute gelernt</span></div>
       <div class="stat streak"><b>${ss.streak ? "🔥 " + ss.streak : "–"}</b><span>${ss.streak === 1 ? "Tag in Folge" : "Tage in Folge"}</span></div>
       <div class="stat due"><b>${all.due}</b><span>fällig</span></div>
       <div class="stat new"><b>${all.newShown}</b><span>neu heute</span></div>
     </div>
     <div class="week">${ss.week.map((w) =>
       `<div class="day${w.today ? " today" : ""}"><div class="bar${w.n ? " on" : ""}" style="height:${w.n ? Math.max(12, (w.n / maxWeek) * 100) : 6}%"></div><small>${w.label}</small></div>`).join("")}
     </div>`;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const prog = document.querySelector("#hero .prog");
    if (prog) prog.style.strokeDashoffset = prog.dataset.target;
  }));

  const names = Object.keys(stats).filter((n) => n !== "__all__")
    .sort((a, b) => a.replace(/::/g, "\u0001").localeCompare(b.replace(/::/g, "\u0001"), "de"));
  const hasChildren = new Set(names.map((n) => n.split("::").slice(0, -1).join("::")).filter(Boolean));

  const row = (name, depth, cls) => {
    const st = stats[name];
    const num = (v, c) => `<span class="${c}${v ? "" : " zero"}">${v}</span>`;
    const sub = hasChildren.has(name) ? `<span class="sub">▸</span>` : "";
    return `<button class="deck ${cls}" style="--depth:${depth}" data-deck="${escapeAttr(name)}">` +
      `<span class="name">${escapeHtml(shortName(name))}${sub}</span>` +
      `<span class="nums">${num(st.newShown, "n")}${num(st.due, "d")}</span></button>`;
  };

  let html = row("__all__", 0, "all");
  names.forEach((n, i) => {
    const depth = n.split("::").length - 1;
    html += row(n, depth, depth ? "child" : "").replace('style="', `style="animation-delay:${Math.min(i, 12) * 25}ms;`);
  });
  $("deck-list").innerHTML = data.cards.length ? html : "";
  $("home-info").textContent = data.cards.length
    ? `${data.cards.length} Karten · Stand ${new Date(data.exportedAt).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })}`
    : (envelope ? "Noch keine Karten. Starte am Mac das Sync-Skript." : "Lade Karten …");
}

function openDeck(deck) {
  settings.deck = deck;
  save(KEY_SETTINGS, settings);
  current = null;
  undoStack = [];
  showView("study");
}

function render() {
  if (view !== "study") { renderHome(); return; }
  $("title").textContent = shortName(settings.deck);
  const q = computeQueue();
  $("c-new").textContent = q.newCount;
  $("c-due").textContent = q.dueCount;
  const cardChanged = (q.next && q.next.id) !== (current && current.id);
  if (cardChanged) pad.clear();
  current = q.next;
  showingAnswer = false;
  $("ai-result").hidden = true;
  document.querySelectorAll("#answer-btns button.suggest").forEach((b) => b.classList.remove("suggest"));
  updateCheckButton();

  if (!current) {
    $("card-wrap").hidden = true;
    $("done").hidden = false;
    $("btn-show").hidden = true;
    $("answer-btns").hidden = true;
    if (q.nextLater < Infinity && q.nextLater - Date.now() < DAY) {
      $("done-text").textContent = "Nächste Karte fällig um " +
        new Date(q.nextLater).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }) + " Uhr.";
    } else {
      $("done-text").textContent = "Alle fälligen Karten in diesem Deck sind erledigt.";
    }
    return;
  }

  $("done").hidden = true;
  $("card-wrap").hidden = false;
  $("btn-show").hidden = false;
  $("answer-btns").hidden = true;
  $("model-css").textContent = data.css[current.model] || "";
  setCardHtml(current.q);
  updateCheckButton();
  if (cardChanged && animsOn()) {
    const w = $("card-wrap");
    w.classList.remove("card-enter"); void w.offsetWidth; w.classList.add("card-enter");
  }
}

function setCardHtml(html) {
  const el = $("card");
  el.innerHTML = html;
  $("main").scrollTop = 0;
  hydrateImages(el);
  if (/\\\(|\\\[/.test(html) && window.MathJax && MathJax.typesetPromise) {
    MathJax.typesetPromise([el]).catch(() => {});
  }
}

function showAnswer() {
  if (!current || showingAnswer) return;
  showingAnswer = true;
  const card = current;
  if (animsOn() && $("card").animate) {
    // Karte umdrehen: halb drehen, Rückseite einsetzen, zurückdrehen
    const el = $("card");
    el.animate([{ transform: "rotateY(0deg)" }, { transform: "rotateY(90deg)" }], { duration: 140, easing: "ease-in" })
      .finished.then(() => {
        if (current !== card) return;
        setCardHtml(card.a);
        el.animate([{ transform: "rotateY(-90deg)" }, { transform: "rotateY(0deg)" }], { duration: 200, easing: "cubic-bezier(.2,.8,.2,1)" });
      });
  } else {
    setCardHtml(current.a);
  }
  const now = Date.now();
  for (let r = 1; r <= 4; r++) {
    const s = schedule(state[current.id], r, now);
    $("p" + r).textContent = s.ivl >= 1 ? fmtInterval(s.ivl * DAY) : fmtInterval(s.due - now);
  }
  $("btn-show").hidden = true;
  $("btn-check").hidden = true;
  $("answer-btns").hidden = false;
}

function answer(rating) {
  if (!current || !showingAnswer) return;
  const prev = state[current.id];
  const rev = { rid: newId(), cardId: current.id, ease: rating, ts: Date.now() };
  const pending = load(KEY_PENDING, []);
  pending.push(rev);
  save(KEY_PENDING, pending);
  scheduleUpload();
  undoStack.push({ id: current.id, deck: current.deck, prev, wasNew: !prev, rid: rev.rid });
  if (undoStack.length > 50) undoStack.shift();
  if (!prev) addToday(KEY_NEWCOUNT, current.deck, rev.rid);
  else if (prev.ivl >= 1) addToday(KEY_REVCOUNT, current.deck, rev.rid);   // Wiederholung (keine Lernstufe)
  state[current.id] = schedule(prev, rating);
  save(KEY_STATE, state);
  bumpStats(1);
  pad.clear();
  render();
}

function undo() {
  const u = undoStack.pop();
  if (!u) { toast("Nichts zum Rückgängigmachen"); return; }
  if (u.prev) state[u.id] = u.prev; else delete state[u.id];
  removeToday(u.rid);
  bumpStats(-1);
  const pending = load(KEY_PENDING, []);
  const i = pending.findIndex((r) => r.rid === u.rid);
  if (i >= 0) { pending.splice(i, 1); save(KEY_PENDING, pending); }
  else if (u.rid) toast("War schon an den Mac gesendet – dort bleibt die Bewertung.");
  save(KEY_STATE, state);
  $("settings").close();
  current = null;
  render();
  toast("Rückgängig gemacht");
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const escapeAttr = escapeHtml;

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 2200);
}

/* ---------- Karten laden & entsperren ---------- */
function applyData(fresh) {
  const changed = !data.exportedAt || fresh.exportedAt !== data.exportedAt;
  data = fresh;
  if (!changed) return false;
  reconcile();
  if (settings.deck !== "__all__" && !data.cards.some((c) => deckMatches(c.deck, settings.deck))) {
    settings.deck = "__all__";
  }
  precacheMedia();
  return true;
}

async function loadData(manual = false) {
  let env;
  try {
    const res = await fetch("data.json?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    // auch beim allerersten Start schon für offline speichern
    try { (await caches.open(CACHE)).put(new URL("data.json", location.href).href, res.clone()); } catch {}
    env = await res.json();
  } catch (e) {
    if (!envelope) showLock("Keine Verbindung – öffne die App einmal mit Internet.", true);
    else if (manual) toast("Karten konnten nicht geladen werden (offline?)");
    return;
  }
  if (envelope && env.iv === envelope.iv && cryptoKey) {
    if (manual) toast(`${data.cards.length} Karten – schon aktuell`);
    return;
  }
  envelope = env;

  // gespeicherten Schlüssel probieren
  const stored = load(KEY_CRYPTO, null);
  if (stored && stored.salt === env.salt) {
    try {
      cryptoKey = await importAesKey(b64d(stored.key));
      const fresh = await decryptEnvelope(cryptoKey, env);
      hideLock();
      const changed = applyData(fresh);
      if (changed || manual) refreshView();
      if (manual) toast(`${data.cards.length} Karten geladen`);
      return;
    } catch { /* Passwort wurde geändert → neu fragen */ }
  }
  cryptoKey = null;
  showLock(stored ? "Das Passwort wurde geändert. Bitte neu eingeben." : "", !!stored);
}

async function unlock(password) {
  if (!envelope) return;
  $("lock-btn").disabled = true;
  setLockMsg("Entschlüssele …", true);
  try {
    const raw = await deriveRawKey(password, envelope.salt, envelope.iter || 310000);
    const key = await importAesKey(raw);
    const fresh = await decryptEnvelope(key, envelope);
    cryptoKey = key;
    save(KEY_CRYPTO, { salt: envelope.salt, key: b64e(raw) });
    $("lock-pw").value = "";
    hideLock();
    data = { decks: [], css: {}, cards: [], exportedAt: 0 };
    applyData(fresh);
    showView("home");
  } catch {
    setLockMsg("Falsches Passwort.");
  } finally {
    $("lock-btn").disabled = false;
  }
}

function refreshView() {
  if (view === "editor") return;
  if (view === "home") renderHome();
  else if (!showingAnswer) render();
}

function showLock(msg = "", info = false) {
  $("lock").hidden = false;
  setLockMsg(msg, info);
}
function hideLock() { $("lock").hidden = true; }
function setLockMsg(msg, info = false) {
  $("lock-msg").textContent = msg;
  $("lock-msg").classList.toggle("info", info);
}

function lockDevice() {
  localStorage.removeItem(KEY_CRYPTO);
  cryptoKey = null;
  mediaUrls.clear();
  data = { decks: [], css: {}, cards: [], exportedAt: 0 };
  $("settings").close();
  $("card").innerHTML = "";
  showView("home");
  showLock("Gesperrt. Dein Lernstand bleibt erhalten.", true);
}

function updateSyncInfo() {
  $("sync-info").textContent = data.exportedAt
    ? `Stand der Karten: ${new Date(data.exportedAt).toLocaleString("de-DE")} · ${data.cards.length} Karten`
    : "Noch keine Karten geladen.";
}

/* ---------- Lernstand sichern / laden ---------- */
async function exportState() {
  const blob = new Blob([JSON.stringify({ state, settings })], { type: "application/json" });
  const name = `anki-lite-lernstand-${dayKey()}.json`;
  const file = new File([blob], name, { type: "application/json" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch { /* abgebrochen */ }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function importState(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      if (!parsed.state || typeof parsed.state !== "object") throw new Error("Ungültige Datei");
      state = parsed.state;
      save(KEY_STATE, state);
      undoStack = [];
      $("settings").close();
      current = null;
      refreshView();
      toast("Lernstand geladen");
    } catch (e) { toast("Import fehlgeschlagen: " + e.message); }
  };
  reader.readAsText(file);
}

/* ---------- Zeichenfeld für den Apple Pencil ----------
 * - Druckempfindlich (Strichdicke folgt dem Stiftdruck)
 * - Handballen-Erkennung: Sobald ein Stift erkannt wurde, werden Finger ignoriert
 * - Wird bei jeder neuen Karte geleert, bleibt beim Aufdecken der Antwort stehen */
const pad = (() => {
  const canvas = $("pad");
  const ctx = canvas.getContext("2d");
  let strokes = [];
  let active = null;
  let activePointer = null;
  let tool = "pen";
  let penSeen = false;
  const inkColor = () => document.body.classList.contains("dark-cards") ? "#a5b4fc" : "#2563eb";

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    if (!r.width) return;
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    redraw();
  }

  const widthFor = (stroke, p) => stroke.tool === "eraser" ? 28 : 1.2 + 4.2 * p;

  function drawSegment(stroke, a, b) {
    ctx.save();
    ctx.globalCompositeOperation = stroke.tool === "eraser" ? "destination-out" : "source-over";
    ctx.strokeStyle = inkColor();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = widthFor(stroke, (a.p + b.p) / 2);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();
  }

  function drawStroke(s) {
    const pts = s.points;
    if (pts.length === 1) drawSegment(s, pts[0], { ...pts[0], x: pts[0].x + 0.1 });
    for (let i = 1; i < pts.length; i++) drawSegment(s, pts[i - 1], pts[i]);
  }

  function redraw() {
    const dpr = window.devicePixelRatio || 1;
    ctx.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
    strokes.forEach(drawStroke);
  }

  function point(e) {
    const r = canvas.getBoundingClientRect();
    const p = e.pointerType === "pen" ? (e.pressure || 0.5) : 0.5;
    return { x: e.clientX - r.left, y: e.clientY - r.top, p };
  }

  function accept(e) {
    if (e.pointerType === "pen") { penSeen = true; return true; }
    if (e.pointerType === "touch" && penSeen) return false;   // Handballen ignorieren
    return true;
  }

  canvas.addEventListener("pointerdown", (e) => {
    if (!accept(e) || activePointer !== null) return;
    e.preventDefault();
    activePointer = e.pointerId;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    active = { tool, points: [point(e)] };
    strokes.push(active);
    drawStroke(active);
  });

  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerId !== activePointer || !active) return;
    e.preventDefault();
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of (events.length ? events : [e])) {
      const p = point(ev);
      const last = active.points[active.points.length - 1];
      active.points.push(p);
      drawSegment(active, last, p);
    }
  });

  const end = (e) => {
    if (e.pointerId !== activePointer) return;
    activePointer = null;
    active = null;
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  document.querySelectorAll("#pad-tools [data-tool]").forEach((b) =>
    b.addEventListener("click", () => {
      tool = b.dataset.tool;
      document.querySelectorAll("#pad-tools [data-tool]").forEach((x) => x.classList.toggle("active", x === b));
    }));
  $("pad-undo").addEventListener("click", () => { strokes.pop(); redraw(); });
  $("pad-clear").addEventListener("click", () => { strokes = []; redraw(); });
  window.addEventListener("resize", resize);

  function setVisible(on) {
    canvas.hidden = !on;
    $("pad-tools").hidden = !on;
    $("btn-draw").classList.toggle("on", on);
    if (on) requestAnimationFrame(resize);
  }

  return {
    clear() { strokes = []; active = null; activePointer = null; redraw(); },
    setVisible,
    hasInk() { return strokes.some((s) => s.tool === "pen"); },
    /* Striche in Zeichenreihenfolge mit Richtung, Koordinaten 0–100 im Bereich der Zeichnung */
    strokeSummary() {
      const ink = strokes.filter((s) => s.tool === "pen" && s.points.length > 1);
      if (!ink.length) return "";
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const s of ink) for (const p of s.points) {
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
      const size = Math.max(1, x1 - x0, y1 - y0);
      const n = (p) => `(${Math.round(((p.x - x0) / size) * 100)}|${Math.round(((p.y - y0) / size) * 100)})`;
      const dir = (a, b) => {
        const dx = b.x - a.x, dy = b.y - a.y;
        const h = Math.abs(dx) < size * 0.08 ? "" : dx > 0 ? "rechts" : "links";
        const v = Math.abs(dy) < size * 0.08 ? "" : dy > 0 ? "unten" : "oben";
        return [v, h].filter(Boolean).join("-") || "Punkt";
      };
      return ink.map((s, i) => {
        const a = s.points[0], b = s.points[s.points.length - 1], m = s.points[Math.floor(s.points.length / 2)];
        return `Strich ${i + 1}: Start ${n(a)} → Mitte ${n(m)} → Ende ${n(b)}, Richtung nach ${dir(a, b)}`;
      }).join("\n");
    },
    /* Zeichnung zuschneiden, auf weißem Hintergrund, als PNG (Base64 ohne Präfix) */
    exportPng() {
      const ink = strokes.filter((s) => s.tool === "pen");
      if (!ink.length) return null;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const s of ink) for (const p of s.points) {
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
      const m = 20; x0 -= m; y0 -= m; x1 += m; y1 += m;
      const scale = Math.min(2, 1024 / Math.max(1, x1 - x0, y1 - y0));
      const out = document.createElement("canvas");
      out.width = Math.round((x1 - x0) * scale);
      out.height = Math.round((y1 - y0) * scale);
      const c = out.getContext("2d");
      c.fillStyle = "#fff"; c.fillRect(0, 0, out.width, out.height);
      c.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
      for (const s of strokes) {
        c.save();
        c.globalCompositeOperation = "source-over";
        c.strokeStyle = s.tool === "eraser" ? "#fff" : "#111827";
        c.lineCap = "round"; c.lineJoin = "round";
        for (let i = 1; i < s.points.length; i++) {
          const a = s.points[i - 1], b = s.points[i];
          c.lineWidth = widthFor(s, (a.p + b.p) / 2);
          c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
        }
        c.restore();
      }
      return out.toDataURL("image/png").split(",")[1];
    },
  };
})();

function setDrawMode(on) {
  settings.draw = on;
  save(KEY_SETTINGS, settings);
  pad.setVisible(on && view === "study");
  updateCheckButton();
}

/* ---------- Offline: alle (verschlüsselten) Bilder vorab laden ---------- */
async function precacheMedia() {
  if (!navigator.onLine) return;
  const ids = new Set();
  const re = /data-m="([0-9a-f]+)"/g;
  for (const c of data.cards) {
    for (const html of [c.q, c.a]) {
      let m; while ((m = re.exec(html))) ids.add(m[1]);
    }
  }
  const list = [...ids].map((id) => new URL("m/" + id + ".bin", location.href).href);
  let cache;
  try { cache = await caches.open(CACHE); } catch { return; }
  const worker = async () => {
    while (list.length) {
      const url = list.pop();
      try { if (!(await cache.match(url))) await cache.add(url); } catch {}
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

function updateOnline() { $("offline").hidden = navigator.onLine; }
window.addEventListener("online", () => { updateOnline(); loadData(); scheduleUpload(3000); });
window.addEventListener("offline", updateOnline);
updateOnline();

// iOS bitten, den Speicher (Lernstand + Offline-Daten) nicht automatisch zu löschen
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

/* ---------- Lernfortschritt → GitHub → Anki am Mac ----------
 * Jede Bewertung wird gemerkt, verschlüsselt (wie die Karten) und in inbox/ im
 * GitHub-Repo abgelegt. Das Skript am Mac trägt sie über AnkiConnect in Anki ein. */
function newId() {
  const a = crypto.getRandomValues(new Uint8Array(9));
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}
function deviceId() {
  let id = load(KEY_DEVICE, null);
  if (!id) {
    const ua = navigator.userAgent;
    const kind = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "iPad"
      : /iPhone/.test(ua) ? "iPhone" : "Browser";
    id = kind + "-" + newId().slice(0, 4);
    save(KEY_DEVICE, id);
  }
  return id;
}
function defaultRepo() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
  const repo = location.pathname.split("/").filter(Boolean)[0];
  return m && repo ? `${m[1]}/${repo}` : "";
}
function ghConfig() { return Object.assign({ token: "", repo: defaultRepo() }, load(KEY_GH, {})); }

let uploadTimer = null;
let uploading = false;
function scheduleUpload(delay = UPLOAD_DELAY) {
  clearTimeout(uploadTimer);
  uploadTimer = setTimeout(() => uploadReviews(), delay);
}

async function uploadReviews(manual = false) {
  const gh = ghConfig();
  const pending = load(KEY_PENDING, []);
  const notesAll = load(KEY_NOTES, []);
  if (uploading) return;
  if (!gh.token || !gh.repo) { if (manual) toast("Erst GitHub-Token speichern"); updateSyncStatus(); return; }
  const limitsAll = load(KEY_LIMIT_PENDING, []);
  if (!pending.length && !notesAll.length && !limitsAll.length) { if (manual) toast("Nichts hochzuladen"); updateSyncStatus(); return; }
  if (!cryptoKey || !navigator.onLine) { if (manual) toast("Offline – wird später hochgeladen"); return; }

  uploading = true;
  const batch = pending.slice(0, 2000);
  const noteBatch = notesAll.slice(0, 5);          // Zeichnungen machen Dateien größer → max. 5 pro Upload
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify({ device: deviceId(), reviews: batch, notes: noteBatch, limits: limitsAll }));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, plain));
    const envelope = JSON.stringify({ v: 1, iv: b64e(iv), ct: b64eBig(ct) });
    const path = `inbox/${deviceId()}-${Date.now()}.json`;
    const res = await fetch(`https://api.github.com/repos/${gh.repo}/contents/${path}`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + gh.token,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message: `Lernfortschritt von ${deviceId()}`, content: btoa(envelope) }),
    });
    if (!res.ok) {
      const hint = res.status === 401 ? "Token ungültig oder abgelaufen"
        : res.status === 403 || res.status === 404 ? "Token hat keinen Schreibzugriff auf dieses Repo"
        : "GitHub-Fehler " + res.status;
      throw new Error(hint);
    }
    const limIds = new Set(limitsAll.map((l) => l.lid));
    save(KEY_LIMIT_PENDING, load(KEY_LIMIT_PENDING, []).filter((l) => !limIds.has(l.lid)));
    const noteIds = new Set(noteBatch.map((n) => n.nid));
    save(KEY_NOTES, load(KEY_NOTES, []).filter((n) => !noteIds.has(n.nid)));
    const sentIds = new Set(batch.map((r) => r.rid));
    save(KEY_PENDING, load(KEY_PENDING, []).filter((r) => !sentIds.has(r.rid)));
    save(KEY_SENT, load(KEY_SENT, []).concat(batch.map(({ rid, cardId, ts }) => ({ rid, cardId, ts }))));
    save(KEY_LASTUP, { ts: Date.now(), error: null });
    if (manual) toast(`${batch.length} Bewertungen, ${noteBatch.length} Karten hochgeladen`);
    if (view === "editor") updateEditorInfo();
  } catch (e) {
    save(KEY_LASTUP, Object.assign(load(KEY_LASTUP, {}), { error: e.message }));
    if (manual) toast("Hochladen fehlgeschlagen: " + e.message);
  } finally {
    uploading = false;
    updateSyncStatus();
    if ((load(KEY_PENDING, []).length || load(KEY_NOTES, []).length || load(KEY_LIMIT_PENDING, []).length) && !load(KEY_LASTUP, {}).error) scheduleUpload(5000);
  }
}
function b64eBig(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

function updateSyncStatus() {
  const el = $("sync-status");
  if (!el) return;
  const gh = ghConfig();
  const pending = load(KEY_PENDING, []).length;
  const sent = load(KEY_SENT, []).length;
  const notesWaiting = load(KEY_NOTES, []).length;
  const last = load(KEY_LASTUP, {});
  if (!gh.token) { el.textContent = `Noch nicht eingerichtet. ${pending} Bewertungen warten.`; return; }
  let t = `Gerät: ${deviceId()} · ${pending} Bewertungen + ${notesWaiting} neue Karten warten auf Upload · ${sent} warten auf den Mac`;
  if (last.ts) t += ` · zuletzt hochgeladen ${new Date(last.ts).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`;
  if (last.error) t += ` · ⚠️ ${last.error}`;
  el.textContent = t;
}

/* ---------- Neue Karten (mit Apple-Pencil-Zeichnungen) ----------
 * Die Karte wartet verschlüsselt in der Upload-Warteschlange; das Skript am Mac legt sie in
 * Anki an (Notiztyp "Basic"/"Einfach"). Danach kommt sie wie jede andere Karte in die App. */
function makeSketch(canvas) {
  const ctx = canvas.getContext("2d");
  const box = canvas.parentElement;
  let strokes = [], active = null, activePointer = null, tool = "pen", penSeen = false;
  const INK = "#111827";

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    if (!r.width) return;
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    redraw();
  }
  const width = (s, p) => s.tool === "eraser" ? 26 : 1.4 + 4 * p;
  function seg(c, s, a, b) {
    c.strokeStyle = s.tool === "eraser" ? "#ffffff" : INK;
    c.lineCap = "round"; c.lineJoin = "round";
    c.lineWidth = width(s, (a.p + b.p) / 2);
    c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
  }
  function drawStroke(c, s) {
    const pts = s.points;
    if (pts.length === 1) seg(c, s, pts[0], { ...pts[0], x: pts[0].x + 0.1 });
    for (let i = 1; i < pts.length; i++) seg(c, s, pts[i - 1], pts[i]);
  }
  function redraw() {
    const dpr = window.devicePixelRatio || 1;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width / dpr, canvas.height / dpr);
    strokes.forEach((s) => drawStroke(ctx, s));
    box.classList.toggle("has-ink", strokes.length > 0);
  }
  function point(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, p: e.pointerType === "pen" ? (e.pressure || 0.5) : 0.5 };
  }
  canvas.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "pen") penSeen = true;
    else if (e.pointerType === "touch" && penSeen) return;      // Handballen ignorieren
    if (activePointer !== null) return;
    e.preventDefault();
    activePointer = e.pointerId;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    active = { tool, points: [point(e)] };
    strokes.push(active);
    box.classList.add("has-ink");
    drawStroke(ctx, active);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerId !== activePointer || !active) return;
    e.preventDefault();
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of (evs.length ? evs : [e])) {
      const p = point(ev), last = active.points[active.points.length - 1];
      active.points.push(p);
      seg(ctx, active, last, p);
    }
  });
  const end = (e) => { if (e.pointerId === activePointer) { activePointer = null; active = null; } };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("resize", resize);

  return {
    resize,
    setTool(t) { tool = t; },
    undo() { strokes.pop(); redraw(); },
    clear() { strokes = []; redraw(); },
    hasInk() { return strokes.some((s) => s.tool === "pen"); },
    /* Zeichnung zuschneiden und als PNG (Base64, ohne Präfix) zurückgeben */
    exportPng() {
      const ink = strokes.filter((s) => s.tool === "pen");
      if (!ink.length) return null;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const s of ink) for (const p of s.points) {
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
      const pad = 16;
      x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
      const scale = Math.min(2, 1600 / Math.max(1, x1 - x0));
      const out = document.createElement("canvas");
      out.width = Math.round((x1 - x0) * scale);
      out.height = Math.round((y1 - y0) * scale);
      const c = out.getContext("2d");
      c.fillStyle = "#fff"; c.fillRect(0, 0, out.width, out.height);
      c.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
      strokes.forEach((s) => drawStroke(c, s));
      return out.toDataURL("image/png").split(",")[1];
    },
  };
}

const sketches = { front: makeSketch($("ed-front-pad")), back: makeSketch($("ed-back-pad")) };
document.querySelectorAll(".draw-tools").forEach((bar) => {
  const sk = sketches[bar.dataset.pad];
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act;
    if (act === "pen" || act === "eraser") {
      sk.setTool(act);
      bar.querySelectorAll("[data-act=pen],[data-act=eraser]").forEach((x) => x.classList.toggle("active", x === b));
    } else if (act === "undo") sk.undo();
    else if (act === "clear") sk.clear();
  });
});

function allDeckNames() {
  const names = new Set();
  const extra = load(KEY_NOTES, []).map((n) => n.deck).concat(settings.lastDeck ? [settings.lastDeck] : []);
  for (const d of data.decks.concat(extra)) {
    const parts = d.split("::");
    for (let i = 1; i <= parts.length; i++) names.add(parts.slice(0, i).join("::"));
  }
  return [...names].sort((a, b) => a.replace(/::/g, "\u0001").localeCompare(b.replace(/::/g, "\u0001"), "de"));
}

function openEditor() {
  $("title").textContent = "Neue Karte";
  const sel = $("ed-deck");
  sel.innerHTML = "";
  for (const d of allDeckNames()) {
    sel.add(new Option("  ".repeat(d.split("::").length - 1) + d.split("::").pop(), d));
  }
  sel.add(new Option("＋ Neues Deck …", "__new__"));
  const preferred = settings.lastDeck || (settings.deck !== "__all__" ? settings.deck : "");
  sel.value = [...sel.options].some((o) => o.value === preferred) ? preferred : sel.options[0].value;
  $("ed-newdeck").hidden = sel.value !== "__new__";
  requestAnimationFrame(() => { sketches.front.resize(); sketches.back.resize(); });
  updateEditorInfo();
}

function updateEditorInfo() {
  const n = load(KEY_NOTES, []).length;
  $("ed-info").textContent = n
    ? `${n} neue Karte(n) warten auf den Upload. Sie erscheinen in der App, sobald der Mac sie in Anki angelegt hat.`
    : "Neue Karten landen in Anki am Mac und kommen nach dem nächsten Sync in die App.";
}

function saveNote() {
  let deck = $("ed-deck").value;
  if (deck === "__new__") deck = $("ed-newdeck").value.trim().replace(/\s*::\s*/g, "::");
  const front = $("ed-front").value.trim();
  const back = $("ed-back").value.trim();
  if (!deck) { toast("Bitte einen Decknamen eingeben"); return; }
  if (!front && !sketches.front.hasInk()) { toast("Die Vorderseite ist leer"); return; }
  if (!back && !sketches.back.hasInk()) { toast("Die Rückseite ist leer"); return; }

  const note = {
    nid: newId(), deck, front, back, ts: Date.now(),
    frontImg: sketches.front.exportPng(), backImg: sketches.back.exportPng(),
  };
  const notes = load(KEY_NOTES, []);
  notes.push(note);
  try { localStorage.setItem(KEY_NOTES, JSON.stringify(notes)); }
  catch { toast("Speicher voll – bitte erst mit Internet hochladen lassen"); return; }

  settings.lastDeck = deck;
  save(KEY_SETTINGS, settings);
  $("ed-front").value = ""; $("ed-back").value = ""; $("ed-newdeck").value = "";
  sketches.front.clear(); sketches.back.clear();
  if ($("ed-deck").value === "__new__") openEditor();
  $("editor").scrollTop = 0;
  updateEditorInfo();
  toast(ghConfig().token ? "Karte gespeichert ✓" : "Gespeichert – zum Hochladen GitHub-Token in ⚙︎ eintragen");
  scheduleUpload(5000);
}

$("ed-deck").addEventListener("change", (e) => { $("ed-newdeck").hidden = e.target.value !== "__new__"; });
$("ed-save").addEventListener("click", saveNote);
$("btn-add").addEventListener("click", () => showView("editor"));

/* ---------- KI-Prüfung mit Gemini ----------
 * Im Zeichenmodus: Zeichnung + Frage + erwartete Antwort an die Gemini-API schicken.
 * Gemini sagt, ob die handschriftliche Antwort stimmt; die App schlägt eine Bewertung vor. */
function geminiConfig() { return Object.assign({ key: "", model: GEMINI_DEFAULT_MODEL }, load(KEY_GEMINI, {})); }

function updateCheckButton() {
  $("btn-check").hidden = !(view === "study" && settings.draw && geminiConfig().key && current && !showingAnswer);
}

function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
  return (doc.body.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
}
function answerPart(card) {
  const parts = card.a.split(/<hr[^>]*id=["']?answer["']?[^>]*>/i);
  return parts.length > 1 ? parts.slice(1).join("") : card.a;
}
async function blobUrlToBase64(url) {
  const buf = new Uint8Array(await (await fetch(url)).arrayBuffer());
  return b64eBig(buf);
}

function showAiResult(res, model, skipped = []) {
  const box = $("ai-result");
  const v = (res.verdict || "").toLowerCase();
  const cls = v.startsWith("richtig") ? "ok" : v.startsWith("teil") ? "part" : "bad";
  const icon = cls === "ok" ? "✅ Richtig" : cls === "part" ? "🟡 Fast" : "❌ Nicht ganz";
  box.className = "ai-result " + cls;
  box.innerHTML = `<button class="close" aria-label="Schließen">✕</button><b>${icon}</b>` +
    (res.erkannt ? `<div>Erkannt: <b>${escapeHtml(res.erkannt)}</b></div>` : "") +
    (res.feedback ? `<div>${escapeHtml(res.feedback)}</div>` : "") +
    (model ? `<div class="ai-model">${escapeHtml(model)}</div>` : "") +
    skipped.map((x) => `<div class="ai-model">↪︎ ausgewichen von ${escapeHtml(x)}</div>`).join("");
  box.hidden = false;
  box.querySelector(".close").addEventListener("click", () => (box.hidden = true));
  // Antwort aufdecken und passende Bewertung hervorheben (bewerten musst du selbst)
  showAnswer();
  const suggest = cls === "ok" ? 3 : cls === "part" ? 2 : 1;
  document.querySelectorAll("#answer-btns button").forEach((b) =>
    b.classList.toggle("suggest", Number(b.dataset.r) === suggest));
}

async function checkWithGemini() {
  const gm = geminiConfig();
  if (!current || showingAnswer) return;
  if (!gm.key) { toast("Erst Gemini-API-Key in ⚙︎ eintragen"); return; }
  if (!navigator.onLine) { toast("Für die KI-Prüfung brauchst du Internet"); return; }
  const drawing = pad.exportPng();
  if (!drawing) { toast("Erst deine Antwort mit dem Pencil zeichnen"); return; }
  const strokesInfo = pad.strokeSummary();

  const card = current;
  const question = htmlToText(card.q);
  const expected = htmlToText(answerPart(card));
  const parts = [{
    text:
      "Du bist ein geduldiger Tutor und prüfst eine handschriftliche Antwort auf eine Karteikarte.\n" +
      `Frage auf der Karte: «${question || "(nur Bild)"}»\n` +
      `Erwartete Antwort laut Karte: «${expected || "(siehe Referenzbild)"}»\n\n` +
      "Bild 1 ist die handschriftliche Antwort des Lernenden" +
      " (sie kann über den Kartentext geschrieben sein – bewerte nur die Handschrift).\n" +
      "Aufgabe: Lies, was geschrieben wurde, und beurteile, ob es inhaltlich der erwarteten Antwort entspricht.\n" +
      "- Japanische Schrift: Prüfe, ob genau das richtige Zeichen geschrieben wurde und ob die Form erkennbar stimmt" +
      " (typische Verwechslungen: さ/ち, ぬ/め, わ/れ/ね, る/ろ, シ/ツ, ソ/ン). Achte auf Dakuten/Handakuten und kleine Zeichen (ゃゅょっ)." +
      " Die Strichreihenfolge siehst du im Bild nicht – erwähne sie nur, wenn die Form klar auf einen Fehler hindeutet.\n" +
      "- Formeln und Rechnungen: mathematisch gleichwertige Schreibweisen zählen als richtig.\n" +
      (strokesInfo
        ? "\nSo wurde gezeichnet (Striche in Reihenfolge, Koordinaten 0–100, x nach rechts, y nach unten):\n" + strokesInfo + "\n" +
          "Nutze Reihenfolge und Richtung der Striche, um ähnlich aussehende Zeichen zu unterscheiden – " +
          "z. B. ソ/ン und シ/ツ: Bei ン und シ wird der lange Strich von unten links nach OBEN rechts gezogen, " +
          "bei ソ und ツ von oben rechts nach UNTEN links. Bei ソ/ツ sind die kurzen Striche eher senkrecht, bei ン/シ eher waagerecht.\n"
        : "") +
      "- Sei bei unordentlicher, aber eindeutig richtiger Handschrift nachsichtig.\n" +
      "verdict: 'richtig', 'teilweise' oder 'falsch'. erkannt: was du gelesen hast. " +
      "feedback: höchstens zwei kurze Sätze auf Deutsch mit einem konkreten Tipp, falls etwas nicht stimmt.",
  }, { inlineData: { mimeType: "image/png", data: drawing } }];

  // Referenzbild von der Rückseite mitschicken (z. B. selbst gezeichnete Lösung)
  const refId = (answerPart(card).match(/data-m="([0-9a-f]+)"/) || [])[1];
  if (refId) {
    try {
      parts.push({ text: "Bild 2 ist das Referenzbild der richtigen Antwort von der Karte." });
      parts.push({ inlineData: { mimeType: "image/png", data: await blobUrlToBase64(await mediaUrl(refId)) } });
    } catch { /* ohne Referenzbild weiter */ }
  }

  const btn = $("btn-check");
  btn.disabled = true;
  btn.textContent = "🤖 Prüfe …";
  const callGemini = async (model, withThinkingCfg) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 40000);
    const generationConfig = {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          verdict: { type: "STRING", enum: ["richtig", "teilweise", "falsch"] },
          erkannt: { type: "STRING" },
          feedback: { type: "STRING" },
        },
        required: ["verdict", "erkannt", "feedback"],
      },
    };
    // Kurz nachdenken reicht – sonst dauert es so lange, dass Safari abbricht ("Load failed")
    if (withThinkingCfg) generationConfig.thinkingConfig = { thinkingLevel: "low" };
    try {
      return await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json", "x-goog-api-key": gm.key },
        body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
      });
    } catch (e) {
      if (e.name === "AbortError") throw new Error("Gemini antwortet zu langsam – nochmal versuchen oder in ⚙︎ ein schnelleres Modell (z. B. gemini-3.5-flash-lite) eintragen");
      throw new Error("Keine Verbindung zu Gemini (" + e.message + ")");
    } finally {
      clearTimeout(timer);
    }
  };

  const tryModel = async (model) => {
    let r = await callGemini(model, true);
    if (r.status === 400) {
      // ältere Modelle kennen thinkingLevel nicht → ohne diese Einstellung nochmal
      const txt = await r.clone().text();
      if (/thinking/i.test(txt)) r = await callGemini(model, false);
    }
    return r;
  };

  try {
    // Erst das gewählte Modell; bei Überlastung (503/500/429) oder "gibt's nicht" (404) das nächste
    const models = [gm.model, ...GEMINI_FALLBACKS.filter((m) => m !== gm.model)];
    let res, usedModel = models[0];
    const skipped = [];
    for (let i = 0; i < models.length; i++) {
      usedModel = models[i];
      res = await tryModel(models[i]);
      if (![404, 429, 500, 503].includes(res.status)) break;
      // Grund merken, damit man sieht, warum ausgewichen wurde
      let why = "";
      try { why = ((await res.clone().json()).error || {}).message || ""; } catch {}
      const label = res.status === 429 ? "Limit erreicht" : res.status === 404 ? "nicht verfügbar"
        : res.status === 503 ? "überlastet" : "Serverfehler";
      skipped.push(`${models[i]}: ${res.status} ${label}${why ? " – " + why.split("\n")[0].slice(0, 160) : ""}`);
      if (i < models.length - 1) btn.textContent = "🤖 Ausweichen …";
    }
    if (!res.ok) {
      let msg = "Gemini-Fehler " + res.status;
      try { const j = await res.json(); if (j.error && j.error.message) msg += ": " + j.error.message; } catch {}
      if (res.status === 400 && /api key/i.test(msg)) msg = "API-Key ungültig – in ⚙︎ prüfen";
      else if (res.status === 403) msg = "API-Key hat keinen Zugriff (in AI Studio prüfen)";
      else if (res.status === 404) msg = `Modell „${gm.model}“ nicht gefunden – in ⚙︎ ein anderes eintragen`;
      else if (res.status === 429) msg = "Limit erreicht – kurz warten und nochmal";
      throw new Error(msg);
    }
    const j = await res.json();
    const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    if (card !== current) return;                // inzwischen andere Karte
    showAiResult(JSON.parse(text), usedModel, skipped);
  } catch (e) {
    toast(e.message && e.message.length < 160 ? e.message : "KI-Prüfung fehlgeschlagen");
  } finally {
    btn.disabled = false;
    btn.textContent = "🤖 Prüfen";
  }
}

$("btn-check").addEventListener("click", checkWithGemini);
$("btn-gm-save").addEventListener("click", () => {
  save(KEY_GEMINI, { key: $("gm-key").value.trim(), model: $("gm-model").value.trim() || GEMINI_DEFAULT_MODEL });
  toast("Gemini gespeichert");
  updateCheckButton();
});

/* ---------- Events ---------- */
$("lock-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const pw = $("lock-pw").value;
  if (pw) unlock(pw);
});

$("deck-list").addEventListener("click", (e) => {
  const b = e.target.closest("[data-deck]");
  if (b) openDeck(b.dataset.deck);
});
$("btn-back").addEventListener("click", () => showView("home"));
$("btn-done-back").addEventListener("click", () => showView("home"));
$("btn-draw").addEventListener("click", () => setDrawMode(!settings.draw));
$("btn-show").addEventListener("click", showAnswer);
$("card-wrap").addEventListener("click", (e) => { if (!e.target.closest("a")) showAnswer(); });
document.querySelectorAll("#answer-btns button").forEach((b) =>
  b.addEventListener("click", () => answer(Number(b.dataset.r))));

$("btn-settings").addEventListener("click", () => {
  $("new-per-day").value = settings.newPerDay;
  $("rev-per-day").value = settings.revPerDay ?? 50;
  renderLimits();
  $("accent-custom").value = settings.accent || "#7c6cff";
  $("dark-cards").checked = settings.darkCards !== false;
  $("anims").checked = settings.anims !== false;
  applyTheme();
  const gh = ghConfig();
  $("gh-token").value = gh.token;
  $("gh-repo").value = gh.repo;
  const gm = geminiConfig();
  $("gm-key").value = gm.key;
  $("gm-model").value = gm.model;
  updateSyncInfo();
  updateSyncStatus();
  $("settings").showModal();
});
$("new-per-day").addEventListener("change", (e) => {
  settings.newPerDay = Math.max(0, Math.min(999, parseInt(e.target.value, 10) || 0));
  save(KEY_SETTINGS, settings);
  refreshView();
});
$("limits-list").addEventListener("change", (e) => {
  const row = e.target.closest(".limit-row");
  if (!row) return;
  const nw = Math.max(0, parseInt(row.querySelector('[data-k="new"]').value, 10) || 0);
  const rv = Math.max(0, parseInt(row.querySelector('[data-k="rev"]').value, 10) || 0);
  setLimits(row.dataset.cfg, nw, rv);
  renderLimits();
});
$("rev-per-day").addEventListener("change", (e) => {
  settings.revPerDay = Math.max(0, Math.min(9999, parseInt(e.target.value, 10) || 0));
  save(KEY_SETTINGS, settings);
  refreshView();
});
$("btn-reload").addEventListener("click", () => loadData(true));
$("btn-undo").addEventListener("click", undo);
$("btn-export").addEventListener("click", exportState);
$("btn-import").addEventListener("click", () => $("file-import").click());
$("file-import").addEventListener("change", (e) => { if (e.target.files[0]) importState(e.target.files[0]); e.target.value = ""; });
$("btn-lock").addEventListener("click", lockDevice);
function setAccent(c) {
  settings.accent = c;
  save(KEY_SETTINGS, settings);
  applyTheme();
  if (view === "home") renderHome();
}
$("swatches").addEventListener("click", (e) => { const b = e.target.closest(".swatch"); if (b) setAccent(b.dataset.c); });
$("accent-custom").addEventListener("input", (e) => setAccent(e.target.value));
$("dark-cards").addEventListener("change", (e) => { settings.darkCards = e.target.checked; save(KEY_SETTINGS, settings); applyTheme(); });
$("anims").addEventListener("change", (e) => { settings.anims = e.target.checked; save(KEY_SETTINGS, settings); applyTheme(); });
$("btn-gh-save").addEventListener("click", () => {
  save(KEY_GH, { token: $("gh-token").value.trim(), repo: $("gh-repo").value.trim() });
  save(KEY_LASTUP, Object.assign(load(KEY_LASTUP, {}), { error: null }));
  toast("Gespeichert");
  uploadReviews(true);
});
$("btn-sync-now").addEventListener("click", () => uploadReviews(true));

// Tastatur (z. B. iPad mit Magic Keyboard): Leertaste = umdrehen/Gut, 1–4 = Bewertung, z = rückgängig, d = Zeichnen, Esc = Übersicht
document.addEventListener("keydown", (e) => {
  if ($("settings").open || !$("lock").hidden || ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
  if (view !== "study") { if (e.key === "Escape" && view === "editor") showView("home"); return; }
  if (e.key === " " || e.key === "Enter") { e.preventDefault(); showingAnswer ? answer(3) : showAnswer(); }
  else if (["1", "2", "3", "4"].includes(e.key) && showingAnswer) answer(Number(e.key));
  else if (e.key === "z") undo();
  else if (e.key === "d") setDrawMode(!settings.draw);
  else if (e.key === "Escape") showView("home");
});

// Beim Zurückkehren in die App: neue Karten holen und Zähler aktualisieren
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") { loadData(); if (cryptoKey) refreshView(); }
  else uploadReviews();
});
// Lernkarten (1 min / 10 min) tauchen von selbst auf, Zähler bleiben aktuell
setInterval(() => {
  if (!cryptoKey) return;
  if (view === "home") renderHome();
  else if (!showingAnswer && !current) render();
}, 30 * 1000);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

applyTheme();
showView("home");
loadData().then(() => scheduleUpload(5000));

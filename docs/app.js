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
const KEY_NEWCOUNT = "ankiLite.newCount.v1";
const KEY_CRYPTO = "ankiLite.key.v1";
const CACHE = "anki-lite-v3";      // gleicher Name wie im Service Worker

const $ = (id) => document.getElementById(id);

let data = { decks: [], css: {}, cards: [], exportedAt: 0 };
let envelope = null;               // verschlüsselte data.json, wie vom Server geladen
let cryptoKey = null;              // AES-Schlüssel (nur im Speicher)
let state = load(KEY_STATE, {});
let settings = Object.assign({ newPerDay: 20, deck: "__all__", draw: false }, load(KEY_SETTINGS, {}));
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
const importAesKey = (raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);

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
function newToday() {
  const nc = load(KEY_NEWCOUNT, {});
  return nc.day === dayKey() ? nc.count : 0;
}
function addNewToday(delta) {
  save(KEY_NEWCOUNT, { day: dayKey(), count: Math.max(0, newToday() + delta) });
}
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

/* Lernstand aus Anki übernehmen, wenn die Karte am Mac schon gelernt wurde */
function seedFromAnki() {
  let changed = false;
  for (const c of data.cards) {
    if (state[c.id] || c.due == null) continue;
    const base = data.exportedAt || Date.now();
    state[c.id] = {
      ivl: c.ivl >= 1 ? c.ivl : 0,
      ease: c.ease || 2.5,
      step: c.ivl >= 1 ? 0 : 1,
      reps: 1, lapses: 0,
      due: c.due === 0 ? base : dayStartOf(base) + c.due * DAY,
      fromAnki: true,
    };
    changed = true;
  }
  if (changed) save(KEY_STATE, state);
}

/* ---------- Decks & Zähler ---------- */
const deckMatches = (cardDeck, deck) => deck === "__all__" || cardDeck === deck || cardDeck.startsWith(deck + "::");
const shortName = (deck) => deck === "__all__" ? "Alle Decks" : deck.split("::").pop();

function deckStats() {
  const now = Date.now();
  const stats = { __all__: { due: 0, fresh: 0, total: 0 } };
  for (const c of data.cards) {
    const s = state[c.id];
    const parts = c.deck.split("::");
    const names = ["__all__"];
    for (let i = 1; i <= parts.length; i++) names.push(parts.slice(0, i).join("::"));
    for (const n of names) {
      const st = stats[n] || (stats[n] = { due: 0, fresh: 0, total: 0 });
      st.total++;
      if (!s) st.fresh++;
      else if (s.due <= now) st.due++;
    }
  }
  const newLeft = Math.max(0, settings.newPerDay - newToday());
  for (const st of Object.values(stats)) st.newShown = Math.min(st.fresh, newLeft);
  return stats;
}

function computeQueue() {
  const now = Date.now();
  let due = null, ahead = null, firstNew = null;
  let dueCount = 0, newCount = 0, nextLater = Infinity;
  for (const c of data.cards) {
    if (!deckMatches(c.deck, settings.deck)) continue;
    const s = state[c.id];
    if (!s) { newCount++; if (!firstNew) firstNew = c; continue; }
    if (s.due <= now) {
      dueCount++;
      if (!due || s.due < state[due.id].due) due = c;
    } else {
      if (s.due < nextLater) nextLater = s.due;
      if (s.ivl < 1 && s.due <= now + LEARN_AHEAD && (!ahead || s.due < state[ahead.id].due)) ahead = c;
    }
  }
  const newLeft = Math.max(0, settings.newPerDay - newToday());
  newCount = Math.min(newCount, newLeft);
  const next = due || (newLeft > 0 ? firstNew : null) || ahead;
  return { next, dueCount, newCount, nextLater };
}

/* ---------- Ansichten ---------- */
function showView(v) {
  view = v;
  const study = v === "study";
  $("home").hidden = study;
  $("stage").hidden = !study;
  $("footer").hidden = !study;
  $("btn-back").hidden = !study;
  $("counts").hidden = !study;
  $("btn-draw").hidden = !study;
  pad.setVisible(study && !!settings.draw);
  if (study) render(); else renderHome();
}

function renderHome() {
  $("title").textContent = "Anki Lite";
  const stats = deckStats();
  const all = stats.__all__;
  $("summary").innerHTML =
    `<div class="s-due"><b>${all.due}</b><span>fällig</span></div>` +
    `<div class="s-new"><b>${all.newShown}</b><span>neu heute</span></div>`;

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
  for (const n of names) {
    const depth = n.split("::").length - 1;
    html += row(n, depth, depth ? "child" : "");
  }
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
  if ((q.next && q.next.id) !== (current && current.id)) pad.clear();
  current = q.next;
  showingAnswer = false;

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
  setCardHtml(current.a);
  const now = Date.now();
  for (let r = 1; r <= 4; r++) {
    const s = schedule(state[current.id], r, now);
    $("p" + r).textContent = s.ivl >= 1 ? fmtInterval(s.ivl * DAY) : fmtInterval(s.due - now);
  }
  $("btn-show").hidden = true;
  $("answer-btns").hidden = false;
}

function answer(rating) {
  if (!current || !showingAnswer) return;
  const prev = state[current.id];
  undoStack.push({ id: current.id, prev, wasNew: !prev });
  if (undoStack.length > 50) undoStack.shift();
  if (!prev) addNewToday(1);
  state[current.id] = schedule(prev, rating);
  save(KEY_STATE, state);
  pad.clear();
  render();
}

function undo() {
  const u = undoStack.pop();
  if (!u) { toast("Nichts zum Rückgängigmachen"); return; }
  if (u.prev) state[u.id] = u.prev; else delete state[u.id];
  if (u.wasNew) addNewToday(-1);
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
  seedFromAnki();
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
  const INK = "#2563eb";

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
    ctx.strokeStyle = INK;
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
  };
})();

function setDrawMode(on) {
  settings.draw = on;
  save(KEY_SETTINGS, settings);
  pad.setVisible(on && view === "study");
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
window.addEventListener("online", () => { updateOnline(); loadData(); });
window.addEventListener("offline", updateOnline);
updateOnline();

// iOS bitten, den Speicher (Lernstand + Offline-Daten) nicht automatisch zu löschen
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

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
  updateSyncInfo();
  $("settings").showModal();
});
$("new-per-day").addEventListener("change", (e) => {
  settings.newPerDay = Math.max(0, Math.min(999, parseInt(e.target.value, 10) || 0));
  save(KEY_SETTINGS, settings);
  refreshView();
});
$("btn-reload").addEventListener("click", () => loadData(true));
$("btn-undo").addEventListener("click", undo);
$("btn-export").addEventListener("click", exportState);
$("btn-import").addEventListener("click", () => $("file-import").click());
$("file-import").addEventListener("change", (e) => { if (e.target.files[0]) importState(e.target.files[0]); e.target.value = ""; });
$("btn-lock").addEventListener("click", lockDevice);

// Tastatur (z. B. iPad mit Magic Keyboard): Leertaste = umdrehen/Gut, 1–4 = Bewertung, z = rückgängig, d = Zeichnen, Esc = Übersicht
document.addEventListener("keydown", (e) => {
  if ($("settings").open || !$("lock").hidden || ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
  if (view !== "study") return;
  if (e.key === " " || e.key === "Enter") { e.preventDefault(); showingAnswer ? answer(3) : showAnswer(); }
  else if (["1", "2", "3", "4"].includes(e.key) && showingAnswer) answer(Number(e.key));
  else if (e.key === "z") undo();
  else if (e.key === "d") setDrawMode(!settings.draw);
  else if (e.key === "Escape") showView("home");
});

// Beim Zurückkehren in die App: neue Karten holen und Zähler aktualisieren
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") { loadData(); if (cryptoKey) refreshView(); }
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

showView("home");
loadData();

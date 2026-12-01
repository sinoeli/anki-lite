#!/usr/bin/env python3
"""
Anki Lite – Sync-Skript (verschlüsselt)

Holt deine Karten aus Anki (über das Add-on AnkiConnect), verschlüsselt sie
mit deinem Master-Passwort (AES-256-GCM) und legt sie in docs/ ab.
Online liegt danach nur noch unlesbarer Datensalat – auch die Bilder und
Decknamen. Die App auf iPad/iPhone entschlüsselt alles mit demselben Passwort.

Das Passwort wird im macOS-Schlüsselbund gespeichert (nie im Projektordner).

Benutzung:
    python3 sync_anki.py                  # exportieren + verschlüsseln (nur lokal)
    python3 sync_anki.py --push           # … und zu GitHub hochladen
    python3 sync_anki.py --push --watch   # dauerhaft: jede Minute prüfen
    python3 sync_anki.py --set-password   # Master-Passwort ändern
"""
import argparse
import base64
import getpass
import hashlib
import hmac
import html
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ANKI_URL = "http://127.0.0.1:8765"
HERE = os.path.dirname(os.path.abspath(__file__))
DOCS = os.path.join(HERE, "docs")
MEDIA_OUT = os.path.join(DOCS, "m")             # verschlüsselte Bilder
DATA_FILE = os.path.join(DOCS, "data.json")      # verschlüsselte Karten
STATE_FILE = os.path.join(HERE, ".sync_state.json")  # lokal, wird nicht hochgeladen

KEYCHAIN_SERVICE = "anki-lite"
KEYCHAIN_ACCOUNT = "master-password"
PBKDF2_ITER = 310_000

STYLE_RE = re.compile(r"<style[^>]*>.*?</style>", re.S | re.I)
IMG_RE = re.compile(r"""<img\b([^>]*?)\bsrc=(["'])(.*?)\2([^>]*)>""", re.I | re.S)
SOUND_RE = re.compile(r"\[sound:[^\]]+\]")


# ---------------------------------------------------------------- Kryptografie
def load_aesgcm():
    """Lädt die Verschlüsselungs-Bibliothek. Fehlt sie, legt das Skript einmalig eine
    eigene Python-Umgebung im Projektordner an (.venv) und startet sich darin neu.
    So wird nichts an deinem System-/Homebrew-Python verändert."""
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        return AESGCM
    except ImportError:
        pass

    venv_dir = os.path.join(HERE, ".venv")
    venv_py = os.path.join(venv_dir, "bin", "python3")
    if os.path.realpath(sys.prefix) == os.path.realpath(venv_dir):
        # Wir laufen schon in der .venv, aber die Bibliothek fehlt noch → nachinstallieren
        r = subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "cryptography"])
        if r.returncode != 0:
            sys.exit("❌ Installation von 'cryptography' fehlgeschlagen. Internet da? Schick mir die Fehlermeldung.")
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        return AESGCM

    if not os.path.isfile(venv_py):
        print("📦 Richte einmalig eine eigene Python-Umgebung für Anki Lite ein (.venv) …")
        r = subprocess.run([sys.executable, "-m", "venv", venv_dir])
        if r.returncode != 0:
            sys.exit("❌ Konnte die Python-Umgebung nicht anlegen. Schick mir die Fehlermeldung.")
    print("🔁 Starte in der Anki-Lite-Umgebung …")
    sys.stdout.flush()
    os.execv(venv_py, [venv_py, os.path.abspath(__file__), *sys.argv[1:]])


AESGCM = load_aesgcm()


def b64(b):
    return base64.b64encode(b).decode()


def derive_key(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITER, dklen=32)


def encrypt(key, plaintext):
    iv = os.urandom(12)
    return iv, AESGCM(key).encrypt(iv, plaintext, None)


# ---------------------------------------------------------------- Passwort (Schlüsselbund)
def keychain_get():
    if sys.platform != "darwin":
        return None
    r = subprocess.run(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE,
                        "-a", KEYCHAIN_ACCOUNT, "-w"], capture_output=True, text=True)
    return r.stdout.rstrip("\n") if r.returncode == 0 else None


def keychain_set(password):
    if sys.platform != "darwin":
        return
    subprocess.run(["security", "add-generic-password", "-U", "-s", KEYCHAIN_SERVICE,
                    "-a", KEYCHAIN_ACCOUNT, "-w", password], capture_output=True)


def ask_new_password():
    print("🔐 Lege dein Master-Passwort fest. Damit entsperrst du die App auf iPad/iPhone.")
    print("   Tipp: mindestens 10 Zeichen, nicht dasselbe wie für andere Accounts.")
    while True:
        p1 = getpass.getpass("   Passwort: ")
        if len(p1) < 8:
            print("   Bitte mindestens 8 Zeichen.")
            continue
        if getpass.getpass("   Nochmal: ") != p1:
            print("   Stimmt nicht überein, nochmal.")
            continue
        keychain_set(p1)
        if sys.platform == "darwin":
            print("   ✅ Im Schlüsselbund gespeichert – du musst es am Mac nicht nochmal eingeben.")
        return p1


def get_password(force_new=False):
    if not force_new:
        pw = keychain_get()
        if pw:
            return pw
        if sys.platform != "darwin" and os.path.isfile(DATA_FILE):
            return getpass.getpass("🔐 Master-Passwort: ")
    return ask_new_password()


# ---------------------------------------------------------------- Lokaler Zustand
def load_state():
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_state(state):
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f)


# ---------------------------------------------------------------- AnkiConnect
def anki(action, **params):
    body = json.dumps({"action": action, "version": 6, "params": params}).encode()
    req = urllib.request.Request(ANKI_URL, body, {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        res = json.load(r)
    if res.get("error"):
        raise RuntimeError(f"AnkiConnect-Fehler bei '{action}': {res['error']}")
    return res["result"]


def anki_running():
    try:
        anki("version")
        return True
    except (urllib.error.URLError, ConnectionError, TimeoutError, OSError):
        return False


# ---------------------------------------------------------------- Export
def media_id(key, name):
    return hmac.new(key, ("media:" + name).encode("utf-8"), hashlib.sha256).hexdigest()[:32]


def clean_html(text, key, used_media):
    """Style-Blöcke + Sound raus, Bilder auf verschlüsselte IDs umstellen."""
    text = STYLE_RE.sub("", text)
    text = SOUND_RE.sub("", text)

    def repl(m):
        src = m.group(3)
        if src.startswith(("http://", "https://", "data:")):
            return m.group(0)
        name = urllib.parse.unquote(html.unescape(src))
        mid = media_id(key, name)
        used_media[name] = mid
        return f'<img{m.group(1)}data-m="{mid}"{m.group(4)}>'

    return IMG_RE.sub(repl, text).strip()


def due_offsets():
    """Fälligkeit (in Tagen ab heute) für Karten, die in Anki schon gelernt wurden."""
    offs = {}
    for cid in anki("findCards", query="is:learn"):
        offs[cid] = 0
    for cid in anki("findCards", query="is:review prop:due<=0"):
        offs[cid] = 0
    for d in range(1, 31):
        for cid in anki("findCards", query=f"is:review prop:due={d}"):
            offs[cid] = d
    for lo, hi, mid in [(31, 60, 45), (61, 120, 90), (121, 365, 240), (366, 100000, 450)]:
        for cid in anki("findCards", query=f"is:review prop:due>={lo} prop:due<={hi}"):
            offs.setdefault(cid, mid)
    return offs


def export(key):
    card_ids = sorted(anki("findCards", query="deck:*"))
    offsets = due_offsets()
    cards, css, used_media = [], {}, {}

    for i in range(0, len(card_ids), 500):
        for c in anki("cardsInfo", cards=card_ids[i:i + 500]):
            if c.get("queue") == -1:  # gesperrte Karten überspringen
                continue
            model = c.get("modelName", "")
            if model not in css:
                css[model] = c.get("css", "")
            factor = c.get("factor") or 2500
            cards.append({
                "id": c["cardId"],
                "deck": c["deckName"],
                "model": model,
                "q": clean_html(c["question"], key, used_media),
                "a": clean_html(c["answer"], key, used_media),
                "ivl": max(0, int(c.get("interval") or 0)),
                "ease": round(factor / 1000, 2),
                "due": offsets.get(c["cardId"]),
            })

    decks = sorted({c["deck"] for c in cards})
    return {"decks": decks, "css": css, "cards": cards}, used_media


def write_media(key, used_media, state):
    """Verschlüsselt nur neue/geänderte Bilder. Gibt True zurück, wenn sich etwas geändert hat."""
    src_dir = anki("getMediaDirPath")
    os.makedirs(MEDIA_OUT, exist_ok=True)
    known = state.setdefault("media", {})
    changed = False
    for name, mid in used_media.items():
        src = os.path.join(src_dir, name)
        if not os.path.isfile(src):
            continue
        st = os.stat(src)
        sig = f"{st.st_size}:{int(st.st_mtime)}:{mid}"
        dst = os.path.join(MEDIA_OUT, mid + ".bin")
        if known.get(name) == sig and os.path.isfile(dst):
            continue
        with open(src, "rb") as f:
            iv, ct = encrypt(key, f.read())
        with open(dst, "wb") as f:
            f.write(iv + ct)
        known[name] = sig
        changed = True
    # Bilder entfernen, die in keiner Karte mehr vorkommen
    wanted = {mid + ".bin" for mid in used_media.values()}
    for fn in os.listdir(MEDIA_OUT):
        if fn.endswith(".bin") and fn not in wanted:
            os.remove(os.path.join(MEDIA_OUT, fn))
            changed = True
    state["media"] = {n: s for n, s in known.items() if n in used_media}
    return changed


def remove_plaintext_leftovers():
    """Alte unverschlüsselte Dateien aus früheren Versionen löschen."""
    old_cards = os.path.join(DOCS, "cards.json")
    old_media = os.path.join(DOCS, "media")
    if os.path.isfile(old_cards):
        os.remove(old_cards)
        print("🧹 Alte unverschlüsselte cards.json entfernt.")
    if os.path.isdir(old_media):
        shutil.rmtree(old_media)
        print("🧹 Alter unverschlüsselter Bilder-Ordner entfernt.")


def run_once(password, do_push):
    state = load_state()
    # Salt bleibt gleich, solange das Passwort gleich bleibt → die App muss nicht neu entsperrt werden
    key = derive_key(password, base64.b64decode(state["salt"])) if "salt" in state else None
    if key is None or hmac.new(key, b"check", hashlib.sha256).hexdigest() != state.get("kcv"):
        state = {"salt": b64(os.urandom(16))}
        key = derive_key(password, base64.b64decode(state["salt"]))
        state["kcv"] = hmac.new(key, b"check", hashlib.sha256).hexdigest()

    data, used_media = export(key)
    plain = json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    digest = hashlib.sha256(plain.encode()).hexdigest()

    media_changed = write_media(key, used_media, state)
    cards_changed = digest != state.get("hash") or not os.path.isfile(DATA_FILE)
    remove_plaintext_leftovers()

    stamp = time.strftime("%H:%M:%S")
    if cards_changed:
        payload = dict(data, exportedAt=int(time.time() * 1000))
        iv, ct = encrypt(key, json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        envelope = {"v": 1, "kdf": "PBKDF2-SHA256", "iter": PBKDF2_ITER,
                    "salt": state["salt"], "iv": b64(iv), "ct": b64(ct)}
        os.makedirs(DOCS, exist_ok=True)
        with open(DATA_FILE, "w", encoding="utf-8") as f:
            json.dump(envelope, f, separators=(",", ":"))
        state["hash"] = digest
        print(f"[{stamp}] 🔒 {len(data['cards'])} Karten in {len(data['decks'])} Decks verschlüsselt exportiert.")
    elif media_changed:
        print(f"[{stamp}] 🔒 Bilder aktualisiert.")
    else:
        print(f"[{stamp}] Keine Änderungen.")
    save_state(state)

    if do_push and (cards_changed or media_changed):
        push()


# ---------------------------------------------------------------- Git
def git(*args):
    return subprocess.run(["git", "-C", HERE, *args], capture_output=True, text=True)


def push():
    if git("rev-parse", "--is-inside-work-tree").returncode != 0:
        print("⚠️  Dieser Ordner ist noch kein Git-Repository – siehe ANLEITUNG.md.")
        return
    git("add", "-A", "docs")
    if git("diff", "--cached", "--quiet").returncode == 0:
        return
    git("commit", "-m", f"Karten-Update {time.strftime('%Y-%m-%d %H:%M')}")
    r = git("push")
    if r.returncode == 0:
        print("☁️  Hochgeladen – in ca. 1 Minute auf iPad/iPhone verfügbar.")
    else:
        print("⚠️  Hochladen fehlgeschlagen:\n" + r.stderr.strip())


# ---------------------------------------------------------------- Main
def main():
    p = argparse.ArgumentParser(description="Anki-Karten verschlüsselt für die Web-App exportieren")
    p.add_argument("--push", action="store_true", help="nach dem Export zu GitHub hochladen")
    p.add_argument("--watch", action="store_true", help="dauerhaft laufen und regelmäßig prüfen")
    p.add_argument("--interval", type=int, default=60, help="Sekunden zwischen den Prüfungen (Standard 60)")
    p.add_argument("--set-password", action="store_true", help="neues Master-Passwort festlegen")
    args = p.parse_args()

    password = get_password(force_new=args.set_password)

    if not args.watch:
        if not anki_running():
            sys.exit("❌ Anki ist nicht erreichbar. Läuft Anki und ist AnkiConnect installiert?")
        run_once(password, args.push)
        return

    print(f"👀 Watch-Modus: prüfe alle {args.interval} s. Beenden mit Strg+C.")
    while True:
        try:
            if anki_running():
                run_once(password, args.push)
            else:
                print(f"[{time.strftime('%H:%M:%S')}] Anki ist gerade nicht offen – warte …")
        except Exception as e:
            print(f"⚠️  Fehler: {e}")
        time.sleep(args.interval)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nBeendet.")

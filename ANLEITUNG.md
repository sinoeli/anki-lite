# Anki Lite – Einrichtung (Mac + iPad/iPhone)

So funktioniert es:
Anki am Mac → AnkiConnect → `sync_anki.py` (verschlüsselt mit deinem Master-Passwort) → GitHub Pages → Web-App auf iPad/iPhone

Online liegen nur verschlüsselte Daten. Ohne dein Passwort kann niemand Karten, Decknamen oder Bilder lesen.

---

## 1. AnkiConnect in Anki installieren (5 min)

1. Anki am Mac öffnen → **Extras → Erweiterungen → Erweiterungen herunterladen**
2. Code **`2055492159`** eingeben → OK → Anki neu starten.
3. Damit AnkiConnect im Hintergrund nicht einschläft, im Terminal eingeben:
   ```
   defaults write net.ankiweb.dtop NSAppSleepDisabled -bool true
   ```
   Danach Anki noch einmal neu starten.

## 2. Erster Export + Master-Passwort festlegen (5 min)

Während Anki offen ist, im Terminal:
```
cd ~/Downloads/anki-lite
python3 sync_anki.py
```
- Beim ersten Mal installiert das Skript automatisch eine Verschlüsselungs-Bibliothek.
- Dann fragt es nach deinem **Master-Passwort**. Wähl mindestens 10 Zeichen und nicht dasselbe wie bei anderen Accounts. Es wird im Mac-Schlüsselbund gespeichert, am Mac musst du es also nicht nochmal eingeben.
- Wenn alles klappt, steht da: `🔒 … Karten in … Decks verschlüsselt exportiert.`

## 3. GitHub einrichten (einmalig)

1. Kostenlosen Account auf github.com anlegen.
2. GitHub-App fürs Terminal installieren: `brew install gh` (oder den Installer von cli.github.com).
3. Einloggen mit `gh auth login` → GitHub.com → HTTPS → Authenticate Git: Yes → Login with a web browser.
4. Name und E-Mail für Git festlegen (die E-Mail ist die noreply-Adresse von GitHub):
   ```
   git config --global user.name "sinoeli"
   git config --global user.email "363601576+sinoeli@users.noreply.github.com"
   ```

## 4. Hochladen

**Wichtig:** Erst `python3 sync_anki.py` ausführen (Schritt 2), dann hochladen. So landen nur verschlüsselte Daten online.

```
cd ~/Downloads/anki-lite
git init -b main
git add .
git commit -m "Anki Lite (verschlüsselt)"
gh repo create anki-lite --public --source=. --push
```

## 5. GitHub Pages einschalten

1. Auf github.com dein Repo **anki-lite** öffnen → **Settings → Pages**.
2. Source **Deploy from a branch**, Branch **main**, Ordner **/docs** → **Save**.
3. Nach 1–2 Minuten ist die App erreichbar unter **https://sinoeli.github.io/anki-lite/**

## 6. Auf iPad und iPhone installieren

1. Die Adresse in **Safari** öffnen.
2. **Teilen → Zum Home-Bildschirm** (Schalter „Als Web-App öffnen“ anlassen).
3. Die App über das Icon öffnen und einmal dein **Master-Passwort** eingeben. Danach merkt sich das Gerät den Schlüssel. Tipp: iOS bietet an, das Passwort in „Passwörter“ zu speichern.

## 7. Karten automatisch synchronisieren

Lass das hier in einem Terminal-Fenster laufen, solange Anki offen ist:
```
cd ~/Downloads/anki-lite
python3 sync_anki.py --push --watch
```
Das Skript prüft jede Minute, ob es neue oder geänderte Karten gibt, und lädt sie hoch. Etwa eine Minute später sind sie in der App.

---

## Gut zu wissen

- **Hauptseite:** Die App zeigt alle Decks mit **neuen** (blau) und **fälligen** (grün) Karten. Tipp auf ein Deck, um zu lernen. Mit **‹** kommst du zurück zur Übersicht.
- **Verschlüsselung:** AES-256-GCM, der Schlüssel wird mit PBKDF2 (310 000 Runden) aus deinem Passwort abgeleitet. Karten, Decknamen und Bilder sind verschlüsselt. Öffentlich sichtbar ist nur, *wann* du hochgeladen hast und *wie viele* Bilder es ungefähr sind.
- **Passwort ändern:** `python3 sync_anki.py --set-password`, danach einmal `python3 sync_anki.py --push`. Die Geräte fragen dann beim nächsten Öffnen nach dem neuen Passwort.
- **Passwort vergessen?** Am Mac legst du mit `--set-password` einfach ein neues fest, deine Karten liegen ja in Anki. Auf iPad/iPhone gehst du auf ⚙︎ → „Gerät sperren“ und gibst dann das neue Passwort ein. Dein Lernstand bleibt dabei erhalten.
- **Lernstand:** Er wird pro Gerät gespeichert und geht nicht zurück an Anki am Mac. Von einem Gerät aufs andere überträgst du ihn mit ⚙︎ → „Lernstand sichern/laden“.
- **Bisheriger Fortschritt:** Karten, die du in Anki schon gelernt hast, übernimmt die App mit ihrem Fälligkeitsdatum.
- **Offline:** Funktioniert, sobald die App einmal mit Internet geöffnet und entsperrt wurde. Dann sind auch alle Bilder und Formeln gespeichert.
- **Apple Pencil:** Mit ✏️ schaltest du das Zeichenfeld über der Karte ein. Die Strichdicke folgt dem Druck, und der Handballen wird ignoriert. Rechts hast du Radierer, ↶ und 🗑.
- **Tastatur am iPad:** Leertaste = umdrehen/Gut, 1–4 = Bewertung, z = rückgängig, d = Zeichnen, Esc = Übersicht.

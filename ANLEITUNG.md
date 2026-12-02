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

## 8. Lernfortschritt vom Handy zurück zu Anki (optional)

Damit landet alles, was du auf iPhone/iPad lernst, automatisch in Anki am Mac.

**Token erstellen (einmalig):**
1. github.com → Profilbild → **Settings** → ganz unten **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Name: `anki-lite`, Expiration: z. B. **90 days**.
3. Repository access: **Only select repositories** → **anki-lite**.
4. Permissions → Repository permissions → **Contents: Read and write**. Mehr braucht es nicht.
5. **Generate token** → den Token (`github_pat_…`) kopieren.

**In der App (auf jedem Gerät):** ⚙︎ → „Lernfortschritt → Anki am Mac“ → Token einfügen → **Token speichern**.

**So läuft es ab:**
- Jede Bewertung wird gemerkt und etwa 90 Sekunden später bzw. beim Verlassen der App verschlüsselt hochgeladen. Offline gesammelte Bewertungen werden später nachgeschickt.
- Das Skript am Mac holt sie ab (dafür muss Anki offen sein) und trägt sie in Anki ein. Anki rechnet dann mit seinem eigenen Algorithmus weiter.
- Danach übernehmen alle Geräte Ankis Stand. iPhone, iPad und Mac sind dann auf demselben Stand.
- In den Einstellungen siehst du, wie viele Bewertungen noch auf den Upload oder auf den Mac warten.

**Neue Karten am iPad/iPhone erstellen:** Auf der Hauptseite oben rechts **＋** tippen → Deck wählen (oder „Neues Deck …“) → Vorder- und Rückseite ausfüllen. Du kannst tippen, mit dem Pencil in die Textfelder schreiben (wird zu Text) oder im weißen Feld zeichnen (wird als Bild gespeichert) → **Karte speichern**. Die Karte wird verschlüsselt hochgeladen und vom Mac als Notiz vom Typ „Einfach“/„Basic“ mit dem Schlagwort `anki-lite` in Anki angelegt. Nach dem nächsten Sync ist sie auch in der App.

**Token abgelaufen oder verloren?** Auf GitHub löschen und einen neuen erstellen. In der App steht bei einem Problem „⚠️ Token ungültig“.

## 9. KI-Prüfung mit Gemini (optional)

Beim Lernen im Zeichenmodus schreibst du die Antwort mit dem Pencil, tippst auf **🤖 Prüfen**, und Gemini sagt dir, ob sie stimmt. Bei Kana achtet Gemini auch auf typische Verwechslungen. Danach wird die Antwort aufgedeckt und die passende Bewertung hervorgehoben. Bewerten musst du aber selbst.

1. **aistudio.google.com** öffnen → mit deinem Google-Konto anmelden → **Get API key** → **Create API key** → Key kopieren (`AIza…`).
2. In der App: ⚙︎ → „KI-Prüfung (Gemini)“ → Key einfügen → **Gemini speichern**. Das Modell ist auf `gemini-3.8-flash` voreingestellt. Kommt mal „Modell nicht gefunden“, trägst du dort einfach ein aktuelles Flash-Modell ein.
3. Beim Lernen ✏️ einschalten → Antwort zeichnen → **🤖 Prüfen**.

Für Schreibübungen brauchst du Karten in Richtung Lautschrift → Zeichen, z. B. vorne „mi“ und hinten „み“. Die kannst du mit **＋** anlegen. Oder du stellst in Anki den Notiztyp auf „Einfach (beide Richtungen)“ um, dann erzeugt Anki die umgekehrten Karten automatisch.

Hinweis: Für die Prüfung werden deine Zeichnung und der Karteninhalt an Google geschickt.

---

## Gut zu wissen

- **Hauptseite:** Die App zeigt alle Decks mit **neuen** (blau) und **fälligen** (grün) Karten. Tipp auf ein Deck, um zu lernen. Mit **‹** kommst du zurück zur Übersicht.
- **Verschlüsselung:** AES-256-GCM, der Schlüssel wird mit PBKDF2 (310 000 Runden) aus deinem Passwort abgeleitet. Karten, Decknamen und Bilder sind verschlüsselt. Öffentlich sichtbar ist nur, *wann* du hochgeladen hast und *wie viele* Bilder es ungefähr sind.
- **Passwort ändern:** `python3 sync_anki.py --set-password`, danach einmal `python3 sync_anki.py --push`. Die Geräte fragen dann beim nächsten Öffnen nach dem neuen Passwort.
- **Passwort vergessen?** Am Mac legst du mit `--set-password` einfach ein neues fest, deine Karten liegen ja in Anki. Auf iPad/iPhone gehst du auf ⚙︎ → „Gerät sperren“ und gibst dann das neue Passwort ein. Dein Lernstand bleibt dabei erhalten.
- **Lernstand:** Ohne Token (Schritt 8) bleibt er auf dem Gerät. Mit Token wird er automatisch an Anki am Mac geschickt.
- **Bisheriger Fortschritt:** Karten, die du in Anki schon gelernt hast, übernimmt die App mit ihrem Fälligkeitsdatum.
- **Offline:** Funktioniert, sobald die App einmal mit Internet geöffnet und entsperrt wurde. Dann sind auch alle Bilder und Formeln gespeichert.
- **Apple Pencil:** Mit ✏️ schaltest du das Zeichenfeld über der Karte ein. Die Strichdicke folgt dem Druck, und der Handballen wird ignoriert. Rechts hast du Radierer, ↶ und 🗑.
- **Tastatur am iPad:** Leertaste = umdrehen/Gut, 1–4 = Bewertung, z = rückgängig, d = Zeichnen, Esc = Übersicht.

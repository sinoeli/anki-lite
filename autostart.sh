#!/bin/bash
# Anki Lite – Autostart am Mac
# Startet das Sync-Skript automatisch beim Anmelden (auch nach Neustart) und
# hält es im Hintergrund am Laufen. Es lädt Änderungen hoch, sobald Anki offen ist.
#
#   bash autostart.sh install     # einrichten
#   bash autostart.sh status      # läuft es?
#   bash autostart.sh log         # letzte Meldungen anzeigen
#   bash autostart.sh uninstall   # wieder entfernen

set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
LABEL="de.sinoeli.anki-lite"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$DIR/sync.log"
PY="$DIR/.venv/bin/python3"

case "$1" in
  install)
    case "$DIR" in
      "$HOME/Downloads"*|"$HOME/Documents"*|"$HOME/Desktop"*)
        echo "⚠️  macOS lässt Hintergrund-Programme nicht in Downloads/Dokumente/Schreibtisch."
        echo "   Verschieb den Ordner zuerst, z. B.:"
        echo "     mv \"$DIR\" ~/anki-lite && cd ~/anki-lite && rm -rf .venv && bash autostart.sh install"
        exit 1 ;;
    esac

    if ! "$PY" -c "import cryptography" 2>/dev/null; then
      echo "📦 Richte Python-Umgebung ein …"
      rm -rf "$DIR/.venv"
      python3 -m venv "$DIR/.venv"
      "$PY" -m pip install --quiet cryptography
    fi

    if ! security find-generic-password -s anki-lite -a master-password >/dev/null 2>&1; then
      echo "🔐 Noch kein Master-Passwort im Schlüsselbund – einmal festlegen:"
      "$PY" "$DIR/sync_anki.py" --set-password || true
    fi

    mkdir -p "$HOME/Library/LaunchAgents"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PY</string>
    <string>-u</string>
    <string>$DIR/sync_anki.py</string>
    <string>--push</string>
    <string>--watch</string>
  </array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    echo "✅ Autostart eingerichtet. Läuft jetzt im Hintergrund und startet nach jedem Neustart automatisch."
    echo "   Meldungen ansehen: bash autostart.sh log"
    ;;

  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "🗑  Autostart entfernt."
    ;;

  status)
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
      echo "✅ Autostart ist eingerichtet."
      launchctl print "gui/$(id -u)/$LABEL" | grep -E "state =|pid =" | head -2
    else
      echo "❌ Autostart ist nicht eingerichtet."
    fi
    ;;

  log)
    tail -n 30 "$LOG" 2>/dev/null || echo "Noch kein Log vorhanden."
    ;;

  *)
    echo "Benutzung: bash autostart.sh install | status | log | uninstall"
    ;;
esac

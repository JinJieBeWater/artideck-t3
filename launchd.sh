#!/bin/sh
# Installs the launchd agent that keeps `artideck-t3 serve` running; `launchd.sh uninstall` removes it.
set -eu
label=dev.artideck-t3.serve
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
launchctl bootout "$domain/$label" 2>/dev/null || true
if [ "${1-}" = uninstall ]; then
  rm -f "$plist"
  exit 0
fi
entry=$(/usr/bin/readlink -f "$0")
# Artideck replaces a hub started by a different node path, so serve's watchers must find node as agents do.
command -v node >/dev/null || { echo 'launchd.sh: run it from a shell whose PATH has node' >&2; exit 1; }
path=$(printf %s "$PATH" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g')
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
# AbandonProcessGroup keeps a hub that one of serve's watchers started alive across serve's restarts.
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>${entry%/*}/artideck-t3</string><string>serve</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$path</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/artideck-t3.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/artideck-t3.log</string>
</dict>
</plist>
PLIST
launchctl bootstrap "$domain" "$plist"

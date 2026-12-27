#!/bin/sh
# Installs the systemd user service that keeps `artideck-t3 serve` running on Linux; `systemd.sh uninstall` removes it.
set -eu
unit=artideck-t3.service
file="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"
systemctl --user disable --now "$unit" 2>/dev/null || true
if [ "${1-}" = uninstall ]; then
  rm -f "$file"
  systemctl --user daemon-reload
  exit 0
fi
entry=$(readlink -f "$0")
# Artideck replaces a hub started by a different node path, so serve's watchers must find node as agents do.
command -v node >/dev/null || { echo 'systemd.sh: run it from a shell whose PATH has node' >&2; exit 1; }
path=$(printf %s "$PATH" | sed 's/%/%%/g')
mkdir -p "${file%/*}"
# KillMode=process keeps a hub that one of serve's watchers started alive across serve's restarts,
# as AbandonProcessGroup does under launchd.
cat > "$file" <<UNIT
[Unit]
Description=Artideck watchers for T3 Code threads
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
ExecStart="${entry%/*}/artideck-t3" serve
Environment="PATH=$path"
Restart=always
RestartSec=10
KillMode=process

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now "$unit"

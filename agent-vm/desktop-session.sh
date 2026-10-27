#!/bin/sh
# Desktop session of one agent, run by vm-daemon inside the agent's sandboxed systemd service:
#   desktop-session <display-number> <vnc-unix-socket>
# Starts Xvfb, Chromium on the agent's own profile and x11vnc. VNC is served on the unix socket
# only; there is no TCP listener (Xvfb -nolisten tcp, x11vnc -rfbport 0 -rfbportv6 0).
set -eu
umask 077

display=${1:?display number}
socket=${2:?vnc socket}
case "$display" in '' | *[!0-9]*) echo "bad display: $display" >&2; exit 64 ;; esac

export DISPLAY=":$display"
profile="${HOME:?}/.config/chromium-profile"

pids=""
cleanup() {
  # shellcheck disable=SC2086
  [ -z "$pids" ] || kill $pids 2>/dev/null || true
  rm -f "$socket"
}
trap cleanup EXIT INT TERM

Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp &
pids="$!"

tries=0
while [ ! -S "/tmp/.X11-unix/X$display" ]; do
  tries=$((tries + 1))
  [ "$tries" -le 100 ] || { echo "Xvfb did not start" >&2; exit 1; }
  sleep 0.1
done

chromium --user-data-dir="$profile" --no-first-run --disable-dev-shm-usage \
  --window-size=1280,800 about:blank &
pids="$pids $!"

rm -f "$socket"
# The unit allows inet sockets (for the egress proxy), so the IPv6 listener is turned off too:
# -rfbport 0 only covers IPv4; without -rfbportv6 0, x11vnc 0.9.16 still listens on [::]:5900
# (-no6 and -noipv6 do not stop it).
x11vnc -display "$DISPLAY" -unixsock "$socket" -rfbport 0 -rfbportv6 0 -forever -shared -nopw -quiet &
x11vnc_pid=$!
pids="$pids $x11vnc_pid"
wait "$x11vnc_pid"

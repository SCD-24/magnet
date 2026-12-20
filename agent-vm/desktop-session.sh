#!/bin/sh
set -eu
umask 077

display=${1:?display number}
socket=${2:?vnc socket}
case "$display" in '' | *[!0-9]*) echo "bad display: $display" >&2; exit 64 ;; esac

export DISPLAY=":$display"
xauthority=${XAUTHORITY:?}
run_dir=$(dirname "$socket")
bus="$run_dir/bus"
export XDG_RUNTIME_DIR="$run_dir"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$bus"
export ACCESSIBILITY_ENABLED=1

pids=""
cleanup() {
  # shellcheck disable=SC2086
  [ -z "$pids" ] || kill $pids 2>/dev/null || true
  rm -f "$socket" "$bus" "$xauthority"
}
trap cleanup EXIT INT TERM

rm -f "$xauthority"
: >"$xauthority"
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
[ "${#cookie}" -eq 32 ] || { echo "cannot make an X cookie" >&2; exit 1; }
printf 'add %s . %s\n' "$DISPLAY" "$cookie" | xauth -q -f "$xauthority" source -
unset cookie

Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -auth "$xauthority" &
xvfb_pid=$!
pids="$xvfb_pid"

tries=0
while [ ! -S "/tmp/.X11-unix/X$display" ]; do
  tries=$((tries + 1))
  [ "$tries" -le 100 ] || { echo "Xvfb did not start" >&2; exit 1; }
  sleep 0.1
done

rm -f "$bus"
dbus-daemon --session --nofork --nopidfile --address="$DBUS_SESSION_BUS_ADDRESS" &
pids="$pids $!"
tries=0
while [ ! -S "$bus" ]; do
  tries=$((tries + 1))
  [ "$tries" -le 100 ] || { echo "dbus-daemon did not start" >&2; exit 1; }
  sleep 0.1
done

/usr/libexec/at-spi-bus-launcher --launch-immediately &
pids="$pids $!"

stop_window_manager() {
  # shellcheck disable=SC2086
  [ -z "$wm" ] || kill $wm 2>/dev/null || true
  exit 0
}

run_window_manager() {
  trap stop_window_manager TERM INT
  wm=""
  xfwm4 --compositor=off &
  wm=$!
  status=0
  wait "$wm" || status=$?
  echo "xfwm4 exited with status $status; starting openbox" >&2
  openbox &
  wm=$!
  wait "$wm" || true
  wm=""
}

start_desktop() {
  run_window_manager &
  pids="$pids $!"
  NO_AT_BRIDGE=1 xfce4-panel &
  pids="$pids $!"
  NO_AT_BRIDGE=1 xfdesktop &
  pids="$pids $!"
}

start_desktop

rm -f "$socket"
x11vnc -display "$DISPLAY" -unixsock "$socket" -rfbport 0 -rfbportv6 0 -forever -shared -nopw -quiet &
x11vnc_pid=$!
pids="$pids $x11vnc_pid"
(
  while kill -0 "$xvfb_pid" 2>/dev/null; do
    sleep 1
  done
  kill "$x11vnc_pid" 2>/dev/null || true
) &
pids="$pids $!"
wait "$x11vnc_pid"

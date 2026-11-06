#!/bin/sh
# Desktop session of one agent, run by vm-daemon inside the agent's sandboxed systemd service:
#   desktop-session <display-number> <vnc-unix-socket>
# Starts Xvfb, a session D-Bus and the AT-SPI accessibility bus, an XFCE desktop (xfwm4, with
# openbox as the fallback window manager, the panel and xfdesktop), Chromium on the agent's own
# profile and x11vnc. Chromium is supervised: it is restarted after any exit (a crash, a kill, or
# the user closing its window in live view), with a backoff so a crash loop does not spin. VNC is served on the unix socket only; there is no TCP listener (Xvfb
# -nolisten tcp, x11vnc -rfbport 0 -rfbportv6 0). The session bus listens on <run dir>/bus (the
# directory of the VNC socket), where vm-daemon's ui_tree helper finds it.
# X access control: Xvfb's abstract socket is reachable by every agent on the VM, so the server
# runs with -auth on $XAUTHORITY (set by vm-daemon, in the agent's 0700 run directory) holding a
# fresh random MIT-MAGIC-COOKIE-1; only clients that can read that file (this agent, root) connect.
set -eu
umask 077

display=${1:?display number}
socket=${2:?vnc socket}
case "$display" in '' | *[!0-9]*) echo "bad display: $display" >&2; exit 64 ;; esac

export DISPLAY=":$display"
xauthority=${XAUTHORITY:?}
profile="${HOME:?}/.config/chromium-profile"
run_dir=$(dirname "$socket")
bus="$run_dir/bus"
export XDG_RUNTIME_DIR="$run_dir"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$bus"
# Toolkits (Chromium included) export their accessibility tree to AT-SPI only when asked to.
export ACCESSIBILITY_ENABLED=1

pids=""
cleanup() {
  # shellcheck disable=SC2086
  [ -z "$pids" ] || kill $pids 2>/dev/null || true
  rm -f "$socket" "$bus" "$xauthority"
}
trap cleanup EXIT INT TERM

# The cookie never appears in an argv (other agents can read /proc/*/cmdline): od reads it from
# /dev/urandom into a pipe and printf is a shell builtin feeding xauth on stdin.
rm -f "$xauthority"
: >"$xauthority"
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
[ "${#cookie}" -eq 32 ] || { echo "cannot make an X cookie" >&2; exit 1; }
printf 'add %s . %s\n' "$DISPLAY" "$cookie" | xauth -q -f "$xauthority" source -
unset cookie

Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -auth "$xauthority" &
pids="$!"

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

# xfce-desktop:begin
# An XFCE desktop, so a person who takes over can switch, minimize and restore windows (xfwm4 and
# the panel's task list) and, from the desktop's right-click menu, open a terminal or the file
# manager even after Chromium is closed. The parts are started one by one, not through
# xfce4-session. None of them can stop the session: a missing binary or a failed start ends only
# its own background job.

# Runs in the window-manager subshell (which does not inherit the traps): stop what it waits on.
stop_window_manager() {
  # shellcheck disable=SC2086
  [ -z "$wm" ] || kill $wm 2>/dev/null || true
  exit 0
}

# xfwm4, then openbox once xfwm4 exits for any reason (missing, crashed, quit), so there is always
# a window manager whose root menu opens a terminal. The compositor is off: Xvfb has no GPU.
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

# The panel and the desktop stay off the AT-SPI bus, so ui_tree reports the agent's apps rather
# than the XFCE chrome.
start_desktop() {
  run_window_manager &
  pids="$pids $!"
  NO_AT_BRIDGE=1 xfce4-panel &
  pids="$pids $!"
  NO_AT_BRIDGE=1 xfdesktop &
  pids="$pids $!"
}
# xfce-desktop:end

start_desktop

# chromium-supervision:begin
# Restart delay: starts at the first value, doubles per exit up to the cap, and starts over after
# a run that lasted at least the healthy time.
chromium_delay_start=1
chromium_delay_max=30
chromium_healthy_secs=60

# Runs in the supervisor subshell (which does not inherit the traps): stop what it waits on.
stop_supervised() {
  # shellcheck disable=SC2086
  [ -z "$supervised" ] || kill $supervised 2>/dev/null || true
  exit 0
}

# Chromium and the backoff sleep run in the background and are waited on, so TERM interrupts the
# wait and stop_supervised can kill them; a foreground child would delay the trap and be orphaned.
run_chromium() {
  chromium --user-data-dir="$profile" --no-first-run --disable-dev-shm-usage --hide-crash-restore-bubble \
    --disable-background-networking --disable-component-update --force-renderer-accessibility --proxy-server=http://127.0.0.1:3128 --window-size=1280,800 about:blank &
  supervised=$!
  status=0
  wait "$supervised" || status=$?
  supervised=""
}

back_off() {
  sleep "$delay" &
  supervised=$!
  wait "$supervised" || true
  supervised=""
  delay=$((delay * 2))
  [ "$delay" -le "$chromium_delay_max" ] || delay=$chromium_delay_max
}

supervise_chromium() {
  trap stop_supervised TERM INT
  supervised=""
  delay=$chromium_delay_start
  while :; do
    started=$(date +%s)
    run_chromium
    [ $(($(date +%s) - started)) -lt "$chromium_healthy_secs" ] || delay=$chromium_delay_start
    echo "chromium exited with status $status; restarting in ${delay}s" >&2
    back_off
  done
}
# chromium-supervision:end

supervise_chromium &
pids="$pids $!"

rm -f "$socket"
# The unit allows inet sockets (for the egress proxy), so the IPv6 listener is turned off too:
# -rfbport 0 only covers IPv4; without -rfbportv6 0, x11vnc 0.9.16 still listens on [::]:5900
# (-no6 and -noipv6 do not stop it).
x11vnc -display "$DISPLAY" -unixsock "$socket" -rfbport 0 -rfbportv6 0 -forever -shared -nopw -quiet &
x11vnc_pid=$!
pids="$pids $x11vnc_pid"
wait "$x11vnc_pid"

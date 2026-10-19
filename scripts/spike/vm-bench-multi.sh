#!/usr/bin/env bash
# VM driver spike (#182) follow-up: one larger guest running several agent desktops at once
# (an Xvfb display, Chromium and profile per agent), plus resume-to-first-drawn-frame per desktop.
# Rootless, writes only under $MAGNET_VM_DIR (default ~/magnet-vm). Needs setup.sh first.
# Env: GUEST_MIB (default 4096), COUNTS (desktop counts, default "1 2 3 4"), MIN_HOST_TOTAL_MIB (default 7500).
# Each count: boot, pause/resume with first-frame timing, a warm local restore and a cold
# (compressed, page-cache-evicted) restore.
set -euo pipefail
D=${MAGNET_VM_DIR:-$HOME/magnet-vm}
ls -l /dev/kvm; [ -r /dev/kvm ] && [ -w /dev/kvm ] || { echo "KVM_NOT_ACCESSIBLE"; exit 4; }
[ -s "$D/img/rootfs.base.ext4" ] && [ -s "$D/img/vmlinux" ] && [ -x "$D/bin/firecracker" ] || { echo "SETUP_MISSING: run setup.sh"; exit 5; }
echo "zstd: $(command -v zstd || echo absent, using python zlib -1)"
GUEST_MIB=${GUEST_MIB:-4096}; COUNTS=${COUNTS:-1 2 3 4}
total=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo); avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
echo "host MemTotal ${total} MiB, MemAvailable ${avail} MiB"; free -m
if [ "$total" -lt "${MIN_HOST_TOTAL_MIB:-7500}" ] || [ "$avail" -lt $((GUEST_MIB + 600)) ]; then
  echo "MEMORY_NOT_READY: need MemTotal >= ${MIN_HOST_TOTAL_MIB:-7500} MiB and MemAvailable >= $((GUEST_MIB + 600)) MiB; nothing run"; exit 3
fi
cd "$D"
DEBUGFS=$(command -v debugfs || echo /usr/sbin/debugfs)
BASE2=img/rootfs.base2.ext4
if [ -s "$BASE2" ] && grep -q BUILD2_OK logs/build2.log 2>/dev/null; then
  echo "== multi-desktop rootfs already built"
else
  echo "== building multi-desktop rootfs (adds xwd and /sbin/magnet-init2)"
  cp --sparse=always img/rootfs.base.ext4 "$BASE2"
  # The builder VM ended with reboot -f, so the journal may need replaying; debugfs on an
  # unreplayed ext4 corrupts it (seen: "deleted inode referenced"). e2fsck -fy replays it rootless.
  E2FSCK=$(command -v e2fsck || echo /usr/sbin/e2fsck)
  "$E2FSCK" -fy "$BASE2" >/dev/null 2>&1 || [ $? -le 1 ] || { echo "e2fsck failed on $BASE2"; exit 1; }
  mkdir -p dl/multi
  cat > dl/multi/magnet-build2.sh <<'IN'
#!/bin/sh
mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev 2>/dev/null
mount -o remount,rw /
ip link set lo up
if apk add --no-cache xwd >/dev/console 2>&1; then echo BUILD2_OK; else echo BUILD2_FAILED; fi
sync; reboot -f
IN
  cat > dl/multi/magnet-init2 <<'IN'
#!/bin/sh
# Guest init: N agent desktops (Xvfb :99.. + Chromium + own profile), memory lines,
# a per-desktop frame probe (FR <desktop> <hash> s=<seq>) and a 100 ms heartbeat on ttyS0.
mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev 2>/dev/null
mkdir -p /dev/shm; mount -t tmpfs tmpfs /dev/shm; mount -t tmpfs tmpfs /tmp
mount -o remount,rw /
mount /dev/vdb /home && echo HOME_MOUNTED || echo HOME_MOUNT_FAILED
ip link set lo up
N=$(sed -n 's/.*magnet\.desktops=\([0-9]*\).*/\1/p' /proc/cmdline); N=${N:-2}
used() { awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{print t-a}' /proc/meminfo; }
cat > /tmp/page.html <<'HTML'
<!doctype html><html><body style="margin:0;font:48px sans-serif"><div id="t">0</div>
<script>setInterval(function(){var n=Date.now();document.getElementById("t").textContent=n;
document.body.style.background="rgb("+Math.floor(128+127*Math.sin(n/300))+",90,160)";},50);</script></body></html>
HTML
ok=1
for i in $(seq 1 $N); do
  P=/home/agent$i; mkdir -p $P/.chromium
  if [ -f $P/marker.txt ] && [ -f $P/.chromium/magnet-marker ]; then :; else ok=0; date > $P/marker.txt; date > $P/.chromium/magnet-marker; fi
done
sync; [ $ok = 1 ] && echo MARKERS_OK || echo MARKERS_CREATED
sleep 2; echo "MEM0 $(used)"
for i in $(seq 1 $N); do
  d=$((98+i)); port=$((9221+i))
  Xvfb :$d -screen 0 1024x640x24 -nolisten tcp >/tmp/xvfb$i.log 2>&1 &
  sleep 0.5
  DISPLAY=:$d chromium --no-sandbox --disable-gpu --disable-dev-shm-usage --no-first-run \
    --no-default-browser-check --remote-debugging-port=$port --user-data-dir=/home/agent$i/.chromium \
    --window-position=0,0 --window-size=1024,640 file:///tmp/page.html >/tmp/chromium$i.log 2>&1 &
  j=0
  until wget -q -O /dev/null http://127.0.0.1:$port/json/version 2>/dev/null; do
    j=$((j+1)); [ $j -gt 900 ] && { echo "DESKTOP_FAIL $i"; tail -5 /tmp/chromium$i.log; break; }; usleep 200000
  done
  sleep 5; echo "MEM$i $(used)"
done
echo MAGNET_READY
( s=0; while :; do
    for i in $(seq 1 $N); do
      h=$(xwd -root -silent -display :$((98+i)) 2>/dev/null | md5sum | cut -c1-8)
      eval "l=\$last$i"
      if [ "$h" != "$l" ]; then s=$((s+1)); echo "FR $i $h s=$s"; eval "last$i=$h"; fi
    done
    usleep 20000
  done ) &
n=0
while :; do
  n=$((n+1)); m=ok
  for i in $(seq 1 $N); do [ -f /home/agent$i/marker.txt ] && [ -f /home/agent$i/.chromium/magnet-marker ] || m=missing; done
  echo "HB $n m=$m"; usleep 100000
done
IN
  for f in magnet-build2.sh:/magnet-build2.sh magnet-init2:/sbin/magnet-init2; do
    src=dl/multi/${f%%:*}; dst=${f#*:}
    "$DEBUGFS" -w -R "rm $dst" "$BASE2" >/dev/null 2>&1 || true
    "$DEBUGFS" -w -R "write $src $dst" "$BASE2" >/dev/null
    "$DEBUGFS" -w -R "sif $dst mode 0100755" "$BASE2" >/dev/null
    "$DEBUGFS" -w -R "sif $dst uid 0" "$BASE2" >/dev/null
    "$DEBUGFS" -w -R "sif $dst gid 0" "$BASE2" >/dev/null
  done
  "$DEBUGFS" -R "stat /sbin/magnet-init2" "$BASE2" 2>/dev/null | head -2
  timeout 900 qemu-system-x86_64 -M q35,accel=kvm -cpu host -smp 2 -m 768 -nodefaults -no-reboot \
    -display none -serial file:logs/build2.log \
    -kernel img/vmlinux -append "console=ttyS0 panic=1 root=/dev/vda rw init=/magnet-build2.sh ip=10.0.2.15::10.0.2.2:255.255.255.0::eth0:off" \
    -drive file="$BASE2",if=virtio,format=raw -netdev user,id=n0 -device virtio-net-pci,netdev=n0 || true
  tail -n 4 logs/build2.log
  grep -q BUILD2_OK logs/build2.log || { echo "multi-desktop rootfs build failed (see $D/logs/build2.log)"; exit 1; }
fi
for n in $COUNTS; do
  echo "== bench: ${GUEST_MIB} MiB guest, $n desktop(s)"
  GUEST_MIB=$GUEST_MIB DESKTOPS=$n USE_INIT2=1 COLD=1 ROOTFS_BASE="$D/$BASE2" BOOT_ITER=${BOOT_ITER:-1} ITER=${ITER:-2} SNAP_ITER=${SNAP_ITER:-1} \
    "$D/vm-bench.sh" > "runs/multi-$n.out" 2>&1 || echo "bench for $n desktops exited $?"
  grep -v -e '^ ' -e '^[{}]' -e BENCH_JSON "runs/multi-$n.out" | grep -v '^\]' || true
  sed -n '/BENCH_JSON_BEGIN/,/BENCH_JSON_END/p' "runs/multi-$n.out" | sed '1d;$d' > "runs/multi-$n.json"
done
python3 - "$D" $COUNTS <<'PY'
import json, sys
d, counts = sys.argv[1], sys.argv[2:]
allr = {n: json.load(open(f"{d}/runs/multi-{n}.json")) for n in counts}
json.dump(allr, open(f"{d}/runs/multi-all.json", "w"), indent=1)
for n, o in allr.items():
    for r in o["results"]:
        if "error" in r: print(f"{n} desktops {r['vmm']}: ERROR {r['error'][:300]}"); continue
        s = r["summary"]; c = r.get("cold", {})
        print(f"{n} desktops {r['vmm']}: mem_kib={r['guest_mem_used_kib']} rss_mib={r['host_rss_at_mem_mib']} "
              f"resume_hb={s['resume_first_hb_s']} resume_frame={s.get('resume_first_frame_s')} snap={s['snapshot_s']} "
              f"snap_bytes={r['snapshot_bytes']} restore_hb={s['restore_first_hb_s']} restore_frame={s.get('restore_first_frame_s')} cold={c}")
PY
echo MULTI_DONE
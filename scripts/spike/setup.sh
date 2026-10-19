#!/usr/bin/env bash
# VM driver spike (#182): prepare a KVM host for scripts/spike/vm-bench.sh.
# Rootless: needs read/write /dev/kvm, qemu-system-x86_64, curl, python3 and e2fsprogs.
# Everything lands under $MAGNET_VM_DIR (default ~/magnet-vm). Installs no system packages.
set -euo pipefail
D=${MAGNET_VM_DIR:-$HOME/magnet-vm}
FC_VER=v1.17.0
CH_VER=v54.0
KERNEL_URL=https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.15/x86_64/vmlinux-6.1.155
KERNEL_MD5=44d1aea84475e5bed0dd4f27ddfca550
ALPINE_URL=https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86_64/alpine-minirootfs-3.24.2-x86_64.tar.gz
ALPINE_SHA=c5ca053cfe1d85c5b96dff8b9bc57045f7f184a30ffb6b65776409ca90388677
MKFS=$(command -v mkfs.ext4 || echo /usr/sbin/mkfs.ext4)
mkdir -p "$D"/{bin,img,runs,logs,dl}
cd "$D"
log() { echo "[$(date +%H:%M:%S)] $*"; }
fetch() { [ -s "$2" ] || curl -fsSL --retry 3 -o "$2.part" "$1" && { [ -s "$2" ] || mv "$2.part" "$2"; }; }

log "== downloads"
fetch "https://github.com/firecracker-microvm/firecracker/releases/download/$FC_VER/firecracker-$FC_VER-x86_64.tgz" dl/fc.tgz
fetch "https://github.com/firecracker-microvm/firecracker/releases/download/$FC_VER/firecracker-$FC_VER-x86_64.tgz.sha256.txt" dl/fc.sha
[ "$(awk '{print $1}' dl/fc.sha)" = "$(sha256sum dl/fc.tgz | awk '{print $1}')" ] || { echo "firecracker checksum mismatch"; exit 1; }
tar -xzf dl/fc.tgz -C dl
install -m 0755 "dl/release-$FC_VER-x86_64/firecracker-$FC_VER-x86_64" bin/firecracker
fetch "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/$CH_VER/cloud-hypervisor-static" dl/cloud-hypervisor
fetch "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/$CH_VER/ch-remote-static" dl/ch-remote
install -m 0755 dl/cloud-hypervisor bin/cloud-hypervisor
install -m 0755 dl/ch-remote bin/ch-remote
fetch "$KERNEL_URL" img/vmlinux
[ "$(md5sum img/vmlinux | awk '{print $1}')" = "$KERNEL_MD5" ] || { echo "kernel checksum mismatch"; exit 1; }
fetch "$ALPINE_URL" dl/alpine.tgz
[ "$(sha256sum dl/alpine.tgz | awk '{print $1}')" = "$ALPINE_SHA" ] || { echo "alpine checksum mismatch"; exit 1; }
sha256sum bin/* img/vmlinux | tee logs/sha256.txt
bin/firecracker --version | head -1; bin/cloud-hypervisor --version; qemu-system-x86_64 --version | head -1

if [ -s img/rootfs.base.ext4 ] && grep -q BUILD_OK logs/build.log 2>/dev/null; then
  log "== rootfs already built"
else
  log "== staging rootfs"
  rm -rf dl/root && mkdir -p dl/root
  tar -xzf dl/alpine.tgz -C dl/root
  mkdir -p dl/root/{dev,proc,sys,tmp,run,home}
  echo "nameserver 10.0.2.3" > dl/root/etc/resolv.conf
  cat > dl/root/magnet-build.sh <<'IN'
#!/bin/sh
mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev 2>/dev/null
mount -o remount,rw /
find / -xdev -exec chown -h 0:0 {} + 2>/dev/null
chmod 1777 /tmp
ip link set lo up
if apk add --no-cache xvfb chromium font-dejavu >/dev/console 2>&1; then
  mkdir -p /home/agent; echo BUILD_OK
else
  echo BUILD_FAILED
fi
sync; reboot -f
IN
  cat > dl/root/sbin/magnet-init <<'IN'
#!/bin/sh
# Guest init for the spike: Xvfb + Chromium, persistence markers, 100 ms heartbeat on ttyS0.
mount -t proc proc /proc; mount -t sysfs sys /sys; mount -t devtmpfs dev /dev 2>/dev/null
mkdir -p /dev/shm; mount -t tmpfs tmpfs /dev/shm; mount -t tmpfs tmpfs /tmp
mount -o remount,rw /
mount /dev/vdb /home && echo HOME_MOUNTED || echo HOME_MOUNT_FAILED
ip link set lo up
mkdir -p /home/agent/.chromium
H=/home/agent/marker.txt; P=/home/agent/.chromium/magnet-marker
if [ -f $H ] && [ -f $P ]; then echo MARKERS_OK; else date > $H; date > $P; sync; echo MARKERS_CREATED; fi
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
sleep 0.5
DISPLAY=:99 chromium --no-sandbox --disable-gpu --disable-dev-shm-usage --no-first-run \
  --no-default-browser-check --remote-debugging-port=9222 --user-data-dir=/home/agent/.chromium \
  about:blank >/tmp/chromium.log 2>&1 &
i=0
until wget -q -O /dev/null http://127.0.0.1:9222/json/version 2>/dev/null; do
  i=$((i+1)); [ $i -gt 600 ] && { echo MAGNET_READY_FAIL; tail -5 /tmp/chromium.log; break; }; usleep 200000
done
[ $i -le 600 ] && echo MAGNET_READY
n=0
while :; do
  n=$((n+1)); [ -f $H ] && [ -f $P ] && m=ok || m=missing
  echo "HB $n m=$m"; usleep 100000
done
IN
  chmod 0755 dl/root/magnet-build.sh dl/root/sbin/magnet-init
  rm -f img/rootfs.base.ext4
  truncate -s 2G img/rootfs.base.ext4
  "$MKFS" -q -F -E root_owner=0:0 -d dl/root img/rootfs.base.ext4
  log "== builder VM (installs xvfb + chromium through QEMU user networking)"
  timeout 1500 qemu-system-x86_64 -M q35,accel=kvm -cpu host -smp 2 -m 768 -nodefaults -no-reboot \
    -display none -serial file:logs/build.log \
    -kernel img/vmlinux -append "console=ttyS0 panic=1 root=/dev/vda rw init=/magnet-build.sh ip=10.0.2.15::10.0.2.2:255.255.255.0::eth0:off" \
    -drive file=img/rootfs.base.ext4,if=virtio,format=raw \
    -netdev user,id=n0 -device virtio-net-pci,netdev=n0 || true
  tail -n 15 logs/build.log
  grep -q BUILD_OK logs/build.log || { echo "rootfs build failed (see $D/logs/build.log)"; exit 1; }
  rm -rf dl/root
fi
rm -f img/home.ext4; truncate -s 256M img/home.ext4; "$MKFS" -q -F img/home.ext4

log "== smoke boots (1 GiB guest, 180 s timeout each)"
CMDLINE="console=ttyS0 reboot=k panic=1 root=/dev/vda rw init=/sbin/magnet-init"
smoke() { # name logfile pid
  local i=0; while [ $i -lt 900 ]; do
    grep -qE 'MAGNET_READY|Kernel panic' "$2" 2>/dev/null && break; kill -0 "$3" 2>/dev/null || break; sleep 0.2; i=$((i+1)); done
  local r; r=$(grep -oE 'MAGNET_READY(_FAIL)?|Kernel panic|MARKERS_[A-Z]+|HOME_MOUNT[A-Z_]*' "$2" | sort -u | tr '\n' ' ' || true)
  echo "$1: ${r:-no output} after ~$((i/5)) s"; kill "$3" 2>/dev/null; wait "$3" 2>/dev/null || true
  [[ "$r" == *MAGNET_READY\ * || "$r" == *MAGNET_READY ]] || { echo "--- $1 tail:"; tail -n 12 "$2" 2>/dev/null || true; }
}
avail() { awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo; }
for vmm in qemu firecracker cloud-hypervisor; do
  echo "MemAvailable before $vmm: $(avail) MiB"
  cp --sparse=always img/rootfs.base.ext4 img/rootfs.ext4
  L=logs/smoke-$vmm.log; rm -f "$L" runs/*.sock
  case $vmm in
    qemu) qemu-system-x86_64 -M q35,accel=kvm -cpu host -smp 2 -m 1024 -nodefaults -display none \
            -serial file:$L -kernel img/vmlinux -append "$CMDLINE" \
            -drive file=img/rootfs.ext4,if=virtio,format=raw -drive file=img/home.ext4,if=virtio,format=raw & ;;
    firecracker)
      cat > runs/fc-smoke.json <<J
{"boot-source":{"kernel_image_path":"$D/img/vmlinux","boot_args":"$CMDLINE pci=off"},
 "drives":[{"drive_id":"rootfs","path_on_host":"$D/img/rootfs.ext4","is_root_device":true,"is_read_only":false},
           {"drive_id":"home","path_on_host":"$D/img/home.ext4","is_root_device":false,"is_read_only":false}],
 "machine-config":{"vcpu_count":2,"mem_size_mib":1024}}
J
      bin/firecracker --no-api --config-file runs/fc-smoke.json </dev/null >$L 2>&1 & ;;
    cloud-hypervisor) bin/cloud-hypervisor --kernel img/vmlinux --cmdline "$CMDLINE" \
            --disk path=img/rootfs.ext4,image_type=raw path=img/home.ext4,image_type=raw --cpus boot=2 --memory size=1024M \
            --serial file=$L --console off >logs/ch-smoke.stderr 2>&1 & ;;
  esac
  smoke $vmm $L $!
  if [ $vmm = cloud-hypervisor ] && [ -s logs/ch-smoke.stderr ]; then tail -n 5 logs/ch-smoke.stderr; fi
done
du -sh "$D"/img "$D"/bin; df -h "$HOME" | tail -1
log "SETUP_DONE"

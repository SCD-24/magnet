#!/usr/bin/env bash
# #184a: Firecracker cold wake (hibernate -> first drawn frame) with the 4 GiB / 4-desktop guest
# from vm-bench-multi.sh (#348), comparing the wake paths in vm-bench.sh's COLD_VARIANTS.
# Rootless; needs setup.sh and vm-bench-multi.sh run once (same $MAGNET_VM_DIR), plus zstd.
# The uffd variants also need read/write on /dev/userfaultfd (for example
# `sudo setfacl -m u:$USER:rw /dev/userfaultfd`, undone with `setfacl -x u:$USER`); without it
# they are recorded as skipped.
# Env: COLD_VARIANTS (default "zstd pack uffd uffd-lazy"; pack-shm only runs when /dev/shm can hold
#      the whole guest RAM, since a private mapping of a tmpfs file allocates its holes on access),
#      COLD_ITER (default 3),
#      DESKTOPS (default 4), GUEST_MIB (default 4096).
set -euo pipefail
D=${MAGNET_VM_DIR:-$HOME/magnet-vm}
HERE=$(cd "$(dirname "$0")" && pwd)
[ -s "$D/img/rootfs.base2.ext4" ] && grep -q BUILD2_OK "$D/logs/build2.log" 2>/dev/null || { echo "SETUP_MISSING: run vm-bench-multi.sh once"; exit 5; }
command -v zstd >/dev/null || { echo "zstd missing"; exit 5; }
[ -r /dev/kvm ] && [ -w /dev/kvm ] || { echo KVM_NOT_ACCESSIBLE; exit 4; }
GUEST_MIB=${GUEST_MIB:-4096}; DESKTOPS=${DESKTOPS:-4}
VARIANTS=${COLD_VARIANTS:-zstd pack uffd uffd-lazy}
avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
free_disk=$(df -Pm "$D" | awk 'NR==2{print $4}')
shm_free=$(df -Pm /dev/shm 2>/dev/null | awk 'NR==2{print $4}'); shm_free=${shm_free:-0}
echo "host: $(uname -r), nproc $(nproc), MemAvailable ${avail} MiB, disk free ${free_disk} MiB, /dev/shm free ${shm_free} MiB, load $(cut -d' ' -f1-3 /proc/loadavg)"
[ -r /dev/userfaultfd ] && [ -w /dev/userfaultfd ] && echo "userfaultfd: accessible" || echo "userfaultfd: NOT accessible (uffd variants will be skipped)"
[ "$avail" -ge $((GUEST_MIB + 1200)) ] || { echo "MEMORY_NOT_READY: MemAvailable ${avail} < $((GUEST_MIB + 1200)) MiB"; exit 3; }
[ "$free_disk" -ge 10240 ] || { echo "DISK_NOT_READY: need 10 GiB free under $D"; exit 3; }
if [ "$shm_free" -lt $((GUEST_MIB + 512)) ] && [[ " $VARIANTS " == *" pack-shm "* ]]; then
  VARIANTS=$(echo "$VARIANTS" | sed 's/pack-shm//'); echo "dropping pack-shm (/dev/shm free < guest RAM + 512 MiB)"; fi
trap 'rm -rf /dev/shm/magnet-coldwake "$D"/runs/bench/snap-firecracker "$D"/runs/bench/uffd.sock' EXIT
ts=$(date +%Y%m%d-%H%M%S); out="$D/runs/coldwake-$ts"
VMMS=firecracker GUEST_MIB=$GUEST_MIB DESKTOPS=$DESKTOPS USE_INIT2=1 COLD=1 COLD_VARIANTS="$VARIANTS" COLD_ITER=${COLD_ITER:-3} \
  ROOTFS_BASE="$D/img/rootfs.base2.ext4" BOOT_ITER=1 ITER=1 SNAP_ITER=1 SPIKE_DIR="$HERE" MAGNET_VM_DIR="$D" \
  "$HERE/vm-bench.sh" > "$out.out" 2>&1 || echo "vm-bench exited $?"
grep -E '^\[' "$out.out" | grep -v '"handler"' | cut -c1-400 || true
sed -n '/BENCH_JSON_BEGIN/,/BENCH_JSON_END/p' "$out.out" | sed '1d;$d' > "$out.json"
python3 - "$out.json" <<'PY'
import json, sys
o = json.load(open(sys.argv[1]))
for r in o["results"]:
    if "error" in r: print("ERROR", r["error"][:500]); continue
    print(f"warm restore -> first frame (all desktops): {r['summary'].get('restore_first_frame_s')}")
    c = r["cold"]
    for var, s in c["summary"].items():
        print(f"{var:10s} all-frames {s['first_frame_all_desktops_s']}  hb {s['first_hb_s']}  decompress {s['decompress_s']}  bytes {s['compressed_bytes']}  markers {s['markers_ok']}  skipped/failed {s['skipped_or_failed']}")
    for var, rs in c["variants"].items():
        for x in rs:
            if "skipped" in x or "error" in x: print(" ", var, x.get("skipped") or x.get("error", "")[:300]); continue
            h = [e for e in (x.get("handler") or []) if e["ev"] in ("decompressed", "populated", "exit")]
            print(f"  {var}: dec={x['decompress_s']} api={x['restore_api_s']} hb={x['wake_to_hb_s']} frames={[round(f, 2) if f else f for f in x['wake_to_first_frame_s'] or []]} "
                  f"rss={x['rss_after_mib']} alloc_after={x.get('mem_allocated_after_bytes') or (x.get('unpack') or {}).get('allocated_bytes')} pack={x.get('pack')} handler={[(e['ev'], e['t']) for e in h]}")
PY
echo "raw: $out.json"; du -sh "$D" | cut -f1; echo COLDWAKE_DONE

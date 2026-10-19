#!/usr/bin/env bash
# VM driver spike (#182): measure boot, pause/resume and snapshot/restore for QEMU/KVM,
# Firecracker and Cloud Hypervisor on one KVM host, one 1 GiB guest at a time.
# Prerequisite: scripts/spike/setup.sh (same $MAGNET_VM_DIR). Rootless; writes only under it.
# Env: ITER (pause/resume rounds, default 5), SNAP_ITER (snapshot/restore rounds, default 3),
#      BOOT_ITER (cold boots incl. resets, default 3), VMMS (default "qemu firecracker cloud-hypervisor").
set -euo pipefail
D=${MAGNET_VM_DIR:-$HOME/magnet-vm}
exec python3 - "$D" "${ITER:-5}" "${SNAP_ITER:-3}" "${BOOT_ITER:-3}" "${VMMS:-qemu firecracker cloud-hypervisor}" <<'PY'
import http.client, json, os, re, shutil, socket, statistics, subprocess, sys, time, zlib

D, ITER, SNAP_ITER, BOOT_ITER, VMMS = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5].split()
BIN, IMG, RUN = f"{D}/bin", f"{D}/img", f"{D}/runs/bench"
CMD = "console=ttyS0 reboot=k panic=1 root=/dev/vda rw init=/sbin/magnet-init"
HB = re.compile(rb"HB (\d+) m=(\w+)")
ROOTFS, HOME = f"{IMG}/rootfs.ext4", f"{IMG}/home.ext4"
os.makedirs(RUN, exist_ok=True)

def log(*a): print(time.strftime("[%H:%M:%S]"), *a, flush=True)
def avail_mib():
    for l in open("/proc/meminfo"):
        if l.startswith("MemAvailable"): return int(l.split()[1]) // 1024
def read(p):
    try: return open(p, "rb").read()
    except FileNotFoundError: return b""
def last_hb(p):
    m = HB.findall(read(p))
    return (max(int(n) for n, _ in m), m[-1][1].decode()) if m else (0, None)
def poll(fn, timeout, proc=None, step=0.005):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if fn(): return time.monotonic() - t0
        if proc is not None and proc.poll() is not None: raise RuntimeError(f"process exited rc={proc.returncode}")
        time.sleep(step)
    raise TimeoutError(f"timeout after {timeout}s")
def rss_mib(pid):
    try:
        for l in open(f"/proc/{pid}/status"):
            if l.startswith("VmRSS"): return int(l.split()[1]) // 1024
    except FileNotFoundError: return None
def fresh_rootfs():
    subprocess.run(["cp", "--sparse=always", f"{IMG}/rootfs.base.ext4", ROOTFS], check=True)
def tail(p, n=12): return b"\n".join(read(p).splitlines()[-n:]).decode(errors="replace")
def gz1_size(p):
    c, n = zlib.compressobj(1), 0
    with open(p, "rb") as f:
        while b := f.read(8 << 20): n += len(c.compress(b))
    return n + len(c.flush())
def wait_sock(p, proc, timeout=10): poll(lambda: os.path.exists(p), timeout, proc)

class UHTTP(http.client.HTTPConnection):
    def __init__(s, path): super().__init__("localhost", timeout=120); s.path_ = path
    def connect(s): s.sock = socket.socket(socket.AF_UNIX); s.sock.settimeout(120); s.sock.connect(s.path_)

class VMM:
    n = 0
    def __init__(s): s.proc = None; s.logs = []
    def newlog(s):
        VMM.n += 1; p = f"{RUN}/{s.name}-{VMM.n}.serial"; s.logs.append(p)
        if os.path.exists(p): os.remove(p)
        return p
    def popen(s, args, out):
        s.stderr = f"{RUN}/{s.name}-{VMM.n}.stderr"
        s.proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=open(out, "ab") if out else open(s.stderr, "ab"), stderr=open(s.stderr, "ab") if out is None else subprocess.STDOUT)
    def kill(s):
        if s.proc and s.proc.poll() is None:
            s.proc.terminate()
            try: s.proc.wait(10)
            except subprocess.TimeoutExpired: s.proc.kill(); s.proc.wait()
        s.proc = None
    def rmsock(s):
        if os.path.exists(s.sock): os.remove(s.sock)

class Firecracker(VMM):
    name = "firecracker"
    sock = f"{RUN}/fc.sock"
    def api(s, method, path, body=None):
        c = UHTTP(s.sock); c.request(method, path, json.dumps(body) if body is not None else None, {"Content-Type": "application/json"})
        r = c.getresponse(); data = r.read(); c.close()
        if r.status >= 300: raise RuntimeError(f"FC {method} {path}: {r.status} {data[:300]!r}")
    def start_proc(s):
        s.rmsock(); s.serial = s.newlog()
        s.popen([f"{BIN}/firecracker", "--api-sock", s.sock], s.serial); wait_sock(s.sock, s.proc)
    def boot(s):
        s.start_proc()
        s.api("PUT", "/boot-source", {"kernel_image_path": f"{IMG}/vmlinux", "boot_args": CMD + " pci=off"})
        s.api("PUT", "/drives/rootfs", {"drive_id": "rootfs", "path_on_host": ROOTFS, "is_root_device": True, "is_read_only": False})
        s.api("PUT", "/drives/home", {"drive_id": "home", "path_on_host": HOME, "is_root_device": False, "is_read_only": False})
        s.api("PUT", "/machine-config", {"vcpu_count": 2, "mem_size_mib": 1024})
        s.api("PUT", "/actions", {"action_type": "InstanceStart"})
    def pause(s): s.api("PATCH", "/vm", {"state": "Paused"})
    def resume(s): s.api("PATCH", "/vm", {"state": "Resumed"})
    def snapshot(s, d):
        s.api("PUT", "/snapshot/create", {"snapshot_type": "Full", "snapshot_path": f"{d}/vmstate", "mem_file_path": f"{d}/mem"})
        return f"{d}/mem"
    def restore(s, d):
        s.start_proc()
        s.api("PUT", "/snapshot/load", {"snapshot_path": f"{d}/vmstate", "mem_backend": {"backend_type": "File", "backend_path": f"{d}/mem"}, "resume_vm": True})

class CloudHypervisor(VMM):
    name = "cloud-hypervisor"
    sock = f"{RUN}/ch.sock"
    # Fallbacks tried in order if the VMM exits at start: (disk syntax, extra args).
    # Cloud Hypervisor v54 rejects a disk without image_type (ImageTypeRequired).
    variants = [("multi", []), ("repeat", []), ("multi", ["--seccomp", "false"])]
    extra = None
    def remote(s, *a):
        r = subprocess.run([f"{BIN}/ch-remote", "--api-socket", s.sock, *a], capture_output=True, text=True, timeout=180)
        if r.returncode: raise RuntimeError(f"ch-remote {a[0]}: rc={r.returncode} {r.stderr.strip()[:300]}")
    def boot(s):
        tried = []
        for disks, v in ([s.chosen] if s.extra is not None else s.variants):
            s.rmsock(); s.serial = s.newlog()
            a, b = f"path={ROOTFS},image_type=raw", f"path={HOME},image_type=raw"
            dargs = ["--disk", a, b] if disks == "multi" else ["--disk", a, "--disk", b]
            s.popen([f"{BIN}/cloud-hypervisor", "--api-socket", f"path={s.sock}", "--kernel", f"{IMG}/vmlinux", "--cmdline", CMD,
                     *dargs, "--cpus", "boot=2", "--memory", "size=1024M",
                     "--serial", f"file={s.serial}", "--console", "off", *v], None)
            time.sleep(2)
            if s.proc.poll() is None: s.extra = v; s.chosen = (disks, v); return
            tried.append({"disks": disks, "args": v, "rc": s.proc.returncode, "stderr": tail(s.stderr, 8)}); log("cloud-hypervisor start failed", tried[-1])
        raise RuntimeError(f"cloud-hypervisor would not start: {json.dumps(tried)[:2000]}")
    def pause(s): s.remote("pause")
    def resume(s): s.remote("resume")
    def snapshot(s, d):
        s.remote("snapshot", f"file://{d}")
        return f"{d}/memory-ranges"
    def restore(s, d):
        s.rmsock()
        s.popen([f"{BIN}/cloud-hypervisor", "--api-socket", f"path={s.sock}", "--restore", f"source_url=file://{d}", *(s.extra or [])], None)
        wait_sock(s.sock, s.proc, 60); s.remote("resume")

class QMP:
    def __init__(s, path, proc):
        wait_sock(path, proc); s.sk = socket.socket(socket.AF_UNIX); s.sk.connect(path); s.f = s.sk.makefile("rwb")
        s.f.readline(); s.cmd("qmp_capabilities")
    def cmd(s, name, args=None):
        s.f.write(json.dumps({"execute": name, **({"arguments": args} if args else {})}).encode() + b"\n"); s.f.flush()
        while True:
            m = json.loads(s.f.readline())
            if "return" in m: return m["return"]
            if "error" in m: raise RuntimeError(f"QMP {name}: {m['error']}")
    def close(s):
        try: s.sk.close()
        except Exception: pass

class Qemu(VMM):
    name = "qemu"
    sock = f"{RUN}/qmp.sock"
    def args(s):
        return ["qemu-system-x86_64", "-M", "q35,accel=kvm", "-cpu", "host", "-smp", "2", "-m", "1024", "-nodefaults",
                "-display", "none", "-serial", f"file:{s.serial}", "-kernel", f"{IMG}/vmlinux", "-append", CMD,
                "-drive", f"file={ROOTFS},if=virtio,format=raw", "-drive", f"file={HOME},if=virtio,format=raw",
                "-qmp", f"unix:{s.sock},server=on,wait=off"]
    def boot(s, incoming=False):
        s.rmsock(); s.serial = s.newlog()
        s.popen(s.args() + (["-incoming", "defer"] if incoming else []), f"{RUN}/qemu-{VMM.n}.stderr")
        s.q = QMP(s.sock, s.proc)
    def pause(s): s.q.cmd("stop")
    def resume(s): s.q.cmd("cont")
    def wait_mig(s, timeout=300):
        def done():
            st = s.q.cmd("query-migrate").get("status")
            if st == "failed": raise RuntimeError("migration failed")
            return st == "completed"
        poll(done, timeout, s.proc, 0.01)
    def snapshot(s, d):
        s.q.cmd("migrate-set-parameters", {"max-bandwidth": 64 << 30})
        s.q.cmd("migrate", {"uri": f"file:{d}/qemu.state"}); s.wait_mig()
        return f"{d}/qemu.state"
    def restore(s, d):
        s.boot(incoming=True)
        s.q.cmd("migrate-incoming", {"uri": f"file:{d}/qemu.state"})
        poll(lambda: s.q.cmd("query-status").get("status") not in ("inmigrate", "prelaunch"), 300, s.proc, 0.01)
        st = s.q.cmd("query-status").get("status")
        if st == "postmigrate" or st == "internal-error": raise RuntimeError(f"incoming migration ended in {st}")
        if st != "running": s.q.cmd("cont")
    def kill(s):
        if getattr(s, "q", None): s.q.close(); s.q = None
        super().kill()

def stats(xs):
    xs = [x for x in xs if x is not None]
    return {"n": len(xs), "median": round(statistics.median(xs), 3), "min": round(min(xs), 3), "max": round(max(xs), 3)} if xs else None

def bench(v):
    r = {"vmm": v.name, "guest": "1 GiB, 2 vCPU, Alpine 3.24 + Xvfb + Chromium (headful on :99)", "boot_s": [], "reset_markers": [],
         "pause_api_s": [], "paused_ok": [], "resume_api_s": [], "resume_first_hb_s": [], "snapshot_s": [], "restore_first_hb_s": [],
         "restore_markers": [], "snapshot_bytes": None}
    if avail_mib() < 1200: raise RuntimeError(f"MemAvailable {avail_mib()} MiB < 1200; skipped")
    for i in range(BOOT_ITER):
        v.kill(); fresh_rootfs()  # every boot after the first is a reset: fresh rootfs, same home disk
        t0 = time.monotonic(); v.boot()
        poll(lambda: b"MAGNET_READY" in read(v.serial), 240, v.proc, 0.02)
        r["boot_s"].append(time.monotonic() - t0)
        body = read(v.serial)
        if b"MAGNET_READY_FAIL" in body: raise RuntimeError("chromium did not come up: " + tail(v.serial))
        r["reset_markers"].append("MARKERS_OK" in body.decode(errors="replace"))
        log(v.name, f"boot {i+1}: {r['boot_s'][-1]:.2f}s markers_ok={r['reset_markers'][-1]}")
    time.sleep(3); r["rss_running_mib"] = rss_mib(v.proc.pid)
    for i in range(ITER):
        poll(lambda: last_hb(v.serial)[0] > 0, 30, v.proc)
        t = time.monotonic(); v.pause(); r["pause_api_s"].append(time.monotonic() - t)
        n0 = last_hb(v.serial)[0]; time.sleep(1.0); n1 = last_hb(v.serial)[0]
        r["paused_ok"].append(n1 <= n0 + 1)
        t = time.monotonic(); v.resume(); r["resume_api_s"].append(time.monotonic() - t)
        poll(lambda: last_hb(v.serial)[0] > n1, 30, v.proc)
        r["resume_first_hb_s"].append(time.monotonic() - t)
        log(v.name, f"pause/resume {i+1}: pause_api={r['pause_api_s'][-1]*1000:.0f}ms resume_to_hb={r['resume_first_hb_s'][-1]*1000:.0f}ms paused_ok={r['paused_ok'][-1]}")
        time.sleep(0.5)
    for i in range(SNAP_ITER):
        d = f"{RUN}/snap-{v.name}"; shutil.rmtree(d, ignore_errors=True); os.makedirs(d)
        time.sleep(1); v.pause(); n0 = last_hb(v.serial)[0]
        t = time.monotonic(); mem = v.snapshot(d); r["snapshot_s"].append(time.monotonic() - t)
        if i == 0:
            files = [os.path.join(d, f) for f in os.listdir(d)]
            r["snapshot_bytes"] = {"apparent": sum(os.path.getsize(f) for f in files), "allocated": sum(os.stat(f).st_blocks * 512 for f in files),
                                   "mem_gzip1": gz1_size(mem)}
        v.kill(); t = time.monotonic(); v.restore(d)
        log_now = v.serial
        poll(lambda: last_hb(log_now)[0] > n0, 120, v.proc)
        r["restore_first_hb_s"].append(time.monotonic() - t)
        time.sleep(0.5); r["restore_markers"].append(last_hb(v.serial)[1] == "ok")
        log(v.name, f"snapshot/restore {i+1}: save={r['snapshot_s'][-1]:.2f}s restore_to_hb={r['restore_first_hb_s'][-1]:.2f}s markers_ok={r['restore_markers'][-1]}")
    r["rss_after_restore_mib"] = rss_mib(v.proc.pid)
    return r

classes = {"qemu": Qemu, "firecracker": Firecracker, "cloud-hypervisor": CloudHypervisor}
out = {"host": {"kernel": os.uname().release, "nproc": os.cpu_count(), "mem_available_mib_start": avail_mib(),
                "nested_kvm": open("/sys/module/kvm_amd/parameters/nested").read().strip() if os.path.exists("/sys/module/kvm_amd/parameters/nested") else None},
       "started": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "results": []}
for name in VMMS:
    v = classes[name](); log(f"== {name} (MemAvailable {avail_mib()} MiB)")
    try:
        r = bench(v)
    except Exception as e:
        r = {"vmm": name, "error": str(e)[:2000], "serial_tail": tail(v.logs[-1]) if v.logs else None,
             "stderr_tail": tail(v.stderr) if getattr(v, "stderr", None) else None}
        log(name, "FAILED:", r["error"][:500])
    finally:
        v.kill()
        shutil.rmtree(f"{RUN}/snap-{name}", ignore_errors=True)
    if "error" not in r:
        r["extra_args"] = getattr(v, "extra", None)
        r["summary"] = {k: stats(r[k]) for k in ("boot_s", "pause_api_s", "resume_api_s", "resume_first_hb_s", "snapshot_s", "restore_first_hb_s")}
    out["results"].append(r)
out["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
p = f"{D}/runs/bench-{time.strftime('%Y%m%d-%H%M%S')}.json"
json.dump(out, open(p, "w"), indent=1)
print("BENCH_JSON_BEGIN"); print(json.dumps(out, indent=1)); print("BENCH_JSON_END"); log("wrote", p)
PY

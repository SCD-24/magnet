#!/usr/bin/env python3
"""Userfaultfd page server for a Firecracker snapshot restore (#184a cold-wake spike).

Firecracker (backend_type "Uffd") connects to <sock>, sends the guest memory layout as
JSON and the userfaultfd over SCM_RIGHTS. The guest memory comes from a fc_mempack
stream (<prefix>.idx + <prefix>.zst), decompressed while the VM already runs:

- a decompress thread streams `zstd -dc` into a staging buffer, in extent order;
- in "eager" mode a populate thread UFFDIO_COPYs each extent into guest memory as soon
  as it has arrived (so the guest rarely faults, and never per 4 KiB page from a file);
- a fault thread serves the faults that still happen: a zero page gets UFFDIO_ZEROPAGE
  for its whole zero run (up to 64 pages), a non-zero page waits for the stream to
  reach it and is then copied with its neighbours. "lazy" mode has no populate thread.

    fc_uffd_handler.py <sock> <prefix> <log> [eager|lazy]

Spike code: no balloon support (UFFD_EVENT_REMOVE is counted and ignored), one uffd.
"""
import bisect, ctypes, errno, json, mmap, os, select, signal, socket, struct, sys, threading, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fc_mempack as mp

SOCK, PREFIX, LOG = sys.argv[1:4]
MODE = sys.argv[4] if len(sys.argv) > 4 else "eager"
PAGE = mp.PAGE
T0 = time.monotonic()
libc = ctypes.CDLL(None, use_errno=True)
libc.ioctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p]
libc.ioctl.restype = ctypes.c_int
U64, I64 = ctypes.c_uint64, ctypes.c_int64
UFFDIO_WAKE, UFFDIO_COPY, UFFDIO_ZEROPAGE = 0x8010AA02, 0xC028AA03, 0xC020AA04
EV_PAGEFAULT, EV_REMOVE = 0x12, 0x15


class Range(ctypes.Structure): _fields_ = [("start", U64), ("len", U64)]
class Copy(ctypes.Structure): _fields_ = [("dst", U64), ("src", U64), ("len", U64), ("mode", U64), ("copy", I64)]
class Zero(ctypes.Structure): _fields_ = [("start", U64), ("len", U64), ("mode", U64), ("zeropage", I64)]


logf = open(LOG, "a", buffering=1)
stats = {"mode": MODE, "faults": 0, "faults_zero": 0, "faults_data": 0, "faults_waited": 0, "remove_events": 0,
         "copied_bytes": 0, "zeroed_bytes": 0, "eexist": 0}
def log(ev, **kw):
    logf.write(json.dumps({"t": round(time.monotonic() - T0, 4), "ev": ev, **kw, **({"stats": stats} if ev in ("populated", "exit", "tick") else {})}) + "\n")

size, ext = mp.read_idx(PREFIX)
ext_start = [s for s, _ in ext]
ext_cum, c = [], 0
for _, n in ext: ext_cum.append(c); c += n
total_nz = c
staging = mmap.mmap(-1, max(size, PAGE), flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS | getattr(mmap, "MAP_NORESERVE", 0x4000))
STAGE = ctypes.addressof(ctypes.c_char.from_buffer(staging))
ready = 0  # stream pages fully decompressed into staging
cv = threading.Condition()
regions = []  # (base, size, offset)
uffd = -1
populated = False


def page_info(p):
    """(stream index, extent index, offset in extent) for file page p, or None if it is a zero page."""
    i = bisect.bisect_right(ext_start, p) - 1
    if i >= 0 and p < ext_start[i] + ext[i][1]: return ext_cum[i] + p - ext_start[i], i, p - ext_start[i]
    return None


def host_to_file(addr):
    for base, sz, off in regions:
        if base <= addr < base + sz: return off + addr - base, base + sz - addr
    return None, 0


def file_to_host(off):
    for base, sz, roff in regions:
        if roff <= off < roff + sz: return base + off - roff, roff + sz - off
    return None, 0


def wait_ready(idx):
    with cv:
        while ready <= idx: cv.wait()


def copy(dst, src_off, length):
    """UFFDIO_COPY, skipping pages that already exist. Returns bytes copied."""
    done = 0
    while done < length:
        c = Copy(dst + done, STAGE + src_off + done, length - done, 0, 0)
        if libc.ioctl(uffd, UFFDIO_COPY, ctypes.byref(c)) == 0:
            done = length; break
        e = ctypes.get_errno()
        if c.copy > 0: done += c.copy; continue
        if e == errno.EEXIST or c.copy == -errno.EEXIST:
            stats["eexist"] += 1; done += PAGE; continue
        if e == errno.EAGAIN: continue
        raise OSError(e, f"UFFDIO_COPY dst={dst + done:#x}")
    stats["copied_bytes"] += length
    return done


def zeropage(dst, length):
    z = Zero(dst, length, 0, 0)
    if libc.ioctl(uffd, UFFDIO_ZEROPAGE, ctypes.byref(z)) == 0:
        stats["zeroed_bytes"] += length; return
    e = ctypes.get_errno()
    if e in (errno.EEXIST, errno.EAGAIN) or z.zeropage in (-errno.EEXIST, -errno.EAGAIN):
        if length > PAGE: return zeropage(dst, PAGE)  # part of the run exists: just the faulting page
        stats["eexist"] += 1; wake(dst, PAGE); return
    raise OSError(e, f"UFFDIO_ZEROPAGE dst={dst:#x}")


def wake(dst, length):
    r = Range(dst, length); libc.ioctl(uffd, UFFDIO_WAKE, ctypes.byref(r))


def decompress():
    global ready
    z = mp.stream(PREFIX); mv = memoryview(staging)
    for (s, n) in ext:
        off, left = s * PAGE, n * PAGE
        while left:
            k = min(left, 1 << 20)
            mp.read_exact_into(z.stdout, mv[off:off + k])
            off += k; left -= k
            with cv: ready += k // PAGE; cv.notify_all()
    z.stdout.close(); z.wait()
    log("decompressed", nonzero_pages=total_nz)


def populate():
    global populated
    for i, (s, n) in enumerate(ext):
        p = 0
        while p < n:
            k = min(n - p, 256)  # 1 MiB
            wait_ready(ext_cum[i] + p + k - 1)
            off = (s + p) * PAGE
            dst, room = file_to_host(off)
            if dst is None: p += k; continue
            ln = min(k * PAGE, room)
            copy(dst, off, ln); p += ln // PAGE
    populated = True
    log("populated")
    staging.madvise(mmap.MADV_DONTNEED)


def serve(addr):
    stats["faults"] += 1
    a = addr & ~(PAGE - 1)
    off, room = host_to_file(a)
    if off is None: return
    p = off // PAGE
    info = page_info(p)
    if info is None:
        stats["faults_zero"] += 1
        # zero run from the faulting page to the next data page, capped at 64 pages and the region end
        j = bisect.bisect_right(ext_start, p)
        nxt = ext_start[j] if j < len(ext_start) else p + 64
        zeropage(a, min(nxt - p, 64, room // PAGE) * PAGE)
        return
    stats["faults_data"] += 1
    if populated: wake(a, PAGE); return
    idx, i, inside = info
    k = min(ext[i][1] - inside, 16, room // PAGE)
    with cv:
        if ready <= idx + k - 1: stats["faults_waited"] += 1
    wait_ready(idx + k - 1)
    copy(a, off, k * PAGE)


def faults():
    po = select.poll(); po.register(uffd, select.POLLIN)
    while True:
        po.poll(1000)
        try: buf = os.read(uffd, 32 * 64)
        except BlockingIOError: continue
        except OSError as e:
            if e.errno == errno.EAGAIN: continue
            raise
        for o in range(0, len(buf), 32):
            ev = buf[o]
            if ev == EV_PAGEFAULT: serve(struct.unpack_from("<Q", buf, o + 16)[0])
            elif ev == EV_REMOVE: stats["remove_events"] += 1


def on_term(*_):
    log("exit"); logf.flush(); os._exit(0)
signal.signal(signal.SIGTERM, on_term)

threading.Thread(target=decompress, daemon=True).start()
if os.path.exists(SOCK): os.remove(SOCK)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); srv.bind(SOCK); srv.listen(1)
log("listening", nonzero_pages=total_nz, extents=len(ext), size=size)
srv.settimeout(60)
conn, _ = srv.accept()
msg, fds, _, _ = socket.recv_fds(conn, 1 << 16, 1)
uffd = fds[0]
for r in json.loads(msg):
    regions.append((r["base_host_virt_addr"], r["size"], r["offset"]))
log("handshake", regions=[{"size": s, "offset": o} for _, s, o in regions])
if MODE == "eager": threading.Thread(target=populate, daemon=True).start()
ft = threading.Thread(target=faults, daemon=True); ft.start()
while True:
    time.sleep(1)
    if time.monotonic() - T0 < 15: log("tick")

#!/usr/bin/env python3
"""Zero-page-stripped Firecracker guest memory file (#184a cold-wake spike).

A Firecracker full snapshot writes every byte of guest RAM, so a 4 GiB guest gives a
4 GiB `mem` file even when most of it is zero. `pack` keeps only the non-zero 4 KiB
pages: `<prefix>.idx` lists the extents (start page, page count) and `<prefix>.zst`
holds their bytes back to back, compressed with zstd -1. `unpack` rebuilds a sparse
memory file that Firecracker's File backend can map; `stream` feeds the same bytes to
a page server (fc_uffd_handler.py) without writing a file at all.

    fc_mempack.py pack <mem file> <prefix>
    fc_mempack.py unpack <prefix> <out mem file>
"""
import os, shutil, struct, subprocess, sys, time

PAGE = 4096
CHUNK = 2 << 20
ZCHUNK = bytes(CHUNK)
ZPAGE = bytes(PAGE)
HDR = struct.Struct("<4sQQI")
EXT = struct.Struct("<QQ")
MAGIC = b"MPK1"
ZSTD = shutil.which("zstd")


def pack(mem, prefix, level="-1"):
    """Scan `mem`, write the non-zero pages to <prefix>.zst and the extents to <prefix>.idx."""
    if not ZSTD: raise RuntimeError("zstd not found")
    t0 = time.monotonic()
    size = os.path.getsize(mem)
    z = subprocess.Popen([ZSTD, "-q", level, "-T0", "-f", "-", "-o", prefix + ".zst"], stdin=subprocess.PIPE)
    ext, cur_s, cur_n, nz = [], -1, 0, 0
    buf = bytearray(CHUNK); mv = memoryview(buf)
    with open(mem, "rb", buffering=0) as f:
        off = 0
        while off < size:
            n = f.readinto(buf)
            if not n: break
            if n == CHUNK and buf == ZCHUNK:
                off += n; continue
            out = bytearray()
            for p in range(0, n, PAGE):
                pg = mv[p:p + PAGE]
                if pg == ZPAGE[:len(pg)]: continue
                page = (off + p) // PAGE
                if cur_n and cur_s + cur_n == page: cur_n += 1
                else:
                    if cur_n: ext.append((cur_s, cur_n))
                    cur_s, cur_n = page, 1
                out += pg; nz += 1
            if out: z.stdin.write(out)
            off += n
    if cur_n: ext.append((cur_s, cur_n))
    z.stdin.close()
    if z.wait(): raise RuntimeError(f"zstd exited {z.returncode}")
    with open(prefix + ".idx", "wb") as f:
        f.write(HDR.pack(MAGIC, PAGE, size, len(ext)))
        for e in ext: f.write(EXT.pack(*e))
    return {"total_bytes": size, "nonzero_pages": nz, "nonzero_bytes": nz * PAGE, "extents": len(ext),
            "pack_s": round(time.monotonic() - t0, 3)}


def read_idx(prefix):
    with open(prefix + ".idx", "rb") as f:
        magic, page, size, n = HDR.unpack(f.read(HDR.size))
        if magic != MAGIC or page != PAGE: raise RuntimeError("not a fc_mempack index")
        raw = f.read(n * EXT.size)
    return size, [EXT.unpack_from(raw, i * EXT.size) for i in range(n)]


def stream(prefix):
    """Popen of `zstd -dc <prefix>.zst`; read its stdout in extent order."""
    return subprocess.Popen([ZSTD, "-q", "-dc", prefix + ".zst"], stdout=subprocess.PIPE, bufsize=0)


def read_exact_into(f, mv):
    got = 0
    while got < len(mv):
        n = f.readinto(mv[got:])
        if not n: raise EOFError("pack stream ended early")
        got += n
    return got


def unpack(prefix, out):
    """Rebuild a sparse memory file: zero pages stay holes, non-zero pages are written in place."""
    t0 = time.monotonic()
    size, ext = read_idx(prefix)
    z = stream(prefix)
    buf = bytearray(8 << 20); mv = memoryview(buf)
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.ftruncate(fd, size)
        for s, n in ext:
            off, left = s * PAGE, n * PAGE
            while left:
                k = min(left, len(buf))
                read_exact_into(z.stdout, mv[:k])
                os.pwrite(fd, mv[:k], off)
                off += k; left -= k
    finally:
        os.close(fd)
        z.stdout.close()
    if z.wait(): raise RuntimeError(f"zstd -d exited {z.returncode}")
    return {"unpack_s": round(time.monotonic() - t0, 3), "allocated_bytes": os.stat(out).st_blocks * 512}


if __name__ == "__main__":
    cmd, a, b = sys.argv[1:4]
    print(pack(a, b) if cmd == "pack" else unpack(a, b))

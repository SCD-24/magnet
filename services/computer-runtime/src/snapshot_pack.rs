//! MPK2: the zero-page-stripped snapshot pack (SCD-24/magnet#2).
//!
//! A Firecracker full snapshot writes every byte of guest RAM, even when most of it is zero.
//! A pack keeps only the non-zero 4 KiB pages, compressed in independent zstd frames, together
//! with the VMM state blobs, as **one object** in streaming order:
//!
//! ```text
//! header (60 bytes + header_len padding) | manifest | state blobs | memory frames
//! ```
//!
//! # Header (little-endian)
//!
//! | field             | type     | notes                                                       |
//! |-------------------|----------|-------------------------------------------------------------|
//! | magic             | `[u8;4]` | `MPK2`; the spike's `MPK1` is rejected as `BadMagic`        |
//! | `format_major`    | `u16`    | `2`; any other major is `UnsupportedMajor`                  |
//! | `format_minor`    | `u16`    | a minor bump only appends manifest fields; any is accepted  |
//! | `header_len`      | `u32`    | at least 60, at most 4096; bytes after the 60 are skipped   |
//! | `page_size`       | `u32`    | 4096 (2 MiB is reserved for hugepages), repeated in manifest|
//! | `mem_size`        | `u64`    | memory file size, repeated in manifest                      |
//! | `manifest_len`    | `u32`    | at most 16 MiB                                              |
//! | `manifest_sha256` | `[u8;32]`| SHA-256 of the manifest bytes                               |
//!
//! # Manifest: fixed binary, little-endian
//!
//! The header fields that are not covered by `manifest_sha256` (`page_size`, `mem_size`) are
//! repeated inside the manifest and must agree, so the digest the caller took from Postgres
//! covers everything the reader acts on. Strings are a `u16` length plus UTF-8 bytes.
//!
//! ```text
//! page_size u32 | mem_size u64
//! user_id str | vm_id str | snapshot_id str | backend str | compat str | created_at i64
//! extent_count u32, then per extent:  start_page u64 | page_count u64
//! frame_count  u32, then per frame:   uncompressed_len u32 | compressed_len u32 | sha256 [u8;32]
//! blob_count   u32, then per blob:    name str | len u64 | sha256 [u8;32]
//! (trailing bytes: fields added by a later minor version; ignored)
//! ```
//!
//! Extents are sorted, non-empty, non-overlapping and inside `mem_size`. A frame holds at most
//! 4 MiB of non-zero page bytes in extent order, cut on page boundaries, and may span extents.
//! The `sha256` of a frame covers its compressed bytes, so the reader verifies a frame before
//! decompressing it, and no unverified byte is ever yielded.
//!
//! # Integrity and limits
//!
//! The caller passes the expected manifest digest (kept in the `computer.vm` row, the root of
//! trust) and the expected owner. Every bound is checked before anything is allocated from it.
//! Encryption is not part of the pack: it happens at the bucket. Snapshots are a cache, so a
//! major bump is never migrated; stored packs of the old major cost one cold boot each.
//!
//! # Writing
//!
//! The frame hashes must precede the data, so [`write_pack`] works in two passes: it scans the
//! memory file once, compressing frames into a spool file (mode 0600, removed before the call
//! returns), then streams header, manifest, blobs and the spooled frames to the writer.

use std::collections::VecDeque;
use std::fmt;
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use bytes::Bytes;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Bytes per memory page.
pub const PAGE_SIZE: u32 = 4096;
/// Most uncompressed bytes in one frame.
pub const FRAME_MAX: u32 = 4 << 20;
/// Most bytes of manifest a reader accepts.
pub const MANIFEST_MAX: u32 = 16 << 20;
/// Most bytes of one state blob.
pub const BLOB_MAX: u64 = 64 << 20;

const MAGIC: [u8; 4] = *b"MPK2";
const FORMAT_MAJOR: u16 = 2;
const FORMAT_MINOR: u16 = 0;
const HEADER_FIXED: usize = 60;
const HEADER_MAX: u32 = 4096;
/// Compressed frames never need more than the bound zstd documents for 4 MiB of input.
const COMPRESSED_MAX: u32 = FRAME_MAX + (FRAME_MAX >> 8) + 1024;
const SCAN_BUF: usize = 1 << 20;
const ZSTD_LEVEL: i32 = 1;

type Digest32 = [u8; 32];

/// Why a pack could not be written or read. Every variant except `Io` and `Poisoned` means the
/// pack cannot be used; the driver maps them all to an unusable snapshot.
#[derive(Debug)]
pub enum PackError {
    /// The stream does not start with `MPK2`.
    BadMagic,
    /// The format major is not 2.
    UnsupportedMajor(u16),
    /// The manifest does not hash to the expected digest.
    ManifestDigest,
    /// The manifest names a different owner than the caller expected.
    OwnerMismatch,
    /// Frame `index` does not hash to the manifest's digest.
    FrameDigest {
        /// Position of the frame.
        index: usize,
    },
    /// State blob `name` does not hash to the manifest's digest.
    BlobDigest {
        /// Name of the blob.
        name: String,
    },
    /// The stream ended early.
    Truncated,
    /// A length, offset or table is outside its limit or inconsistent.
    Bounds(&'static str),
    /// The manifest bytes do not parse.
    Malformed(&'static str),
    /// Frame `index` passed its digest but does not decompress to its declared size.
    Decompress {
        /// Position of the frame.
        index: usize,
    },
    /// The requested state blob is not in the pack, or was already passed.
    MissingBlob(String),
    /// An earlier call failed, so the stream position is unknown.
    Poisoned,
    /// Reading or writing a file or stream failed.
    Io(std::io::Error),
}

impl fmt::Display for PackError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadMagic => f.write_str("not an MPK2 pack"),
            Self::UnsupportedMajor(m) => write!(f, "unsupported pack major version {m}"),
            Self::ManifestDigest => f.write_str("manifest digest mismatch"),
            Self::OwnerMismatch => f.write_str("pack owner mismatch"),
            Self::FrameDigest { index } => write!(f, "frame {index} digest mismatch"),
            Self::BlobDigest { name } => write!(f, "state blob {name:?} digest mismatch"),
            Self::Truncated => f.write_str("pack truncated"),
            Self::Bounds(what) => write!(f, "pack out of bounds: {what}"),
            Self::Malformed(what) => write!(f, "pack manifest malformed: {what}"),
            Self::Decompress { index } => write!(f, "frame {index} does not decompress"),
            Self::MissingBlob(name) => write!(f, "state blob {name:?} not available"),
            Self::Poisoned => f.write_str("pack reader failed earlier"),
            Self::Io(e) => write!(f, "pack i/o: {e}"),
        }
    }
}

impl std::error::Error for PackError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(e) => Some(e),
            _ => None,
        }
    }
}

impl From<std::io::Error> for PackError {
    fn from(e: std::io::Error) -> Self {
        if e.kind() == std::io::ErrorKind::UnexpectedEof {
            Self::Truncated
        } else {
            Self::Io(e)
        }
    }
}

/// Who a snapshot belongs to. A reader refuses a pack whose owner differs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotOwner {
    /// Owning user.
    pub user_id: String,
    /// The VM the snapshot was taken from.
    pub vm_id: String,
    /// This snapshot.
    pub snapshot_id: String,
}

/// What the caller says about a pack it writes.
#[derive(Debug, Clone)]
pub struct PackMeta {
    /// Owner of the snapshot.
    pub owner: SnapshotOwner,
    /// Backend tag, such as `firecracker`.
    pub backend: &'static str,
    /// The backend's opaque compatibility string.
    pub compat: String,
    /// Creation time, seconds since the Unix epoch.
    pub created_at: i64,
}

/// What [`write_pack`] produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackSummary {
    /// Bytes written to the output.
    pub bytes: u64,
    /// Digest the caller stores and later passes to [`PackReader::open`].
    pub manifest_sha256: Digest32,
    /// Non-zero pages kept.
    pub nonzero_pages: u64,
    /// Number of extents.
    pub extents: u32,
}

/// A run of non-zero pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Extent {
    /// First page of the run.
    pub start_page: u64,
    /// Pages in the run.
    pub page_count: u64,
}

/// One zstd frame in the data section.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameEntry {
    /// Bytes after decompression.
    pub uncompressed_len: u32,
    /// Bytes in the pack.
    pub compressed_len: u32,
    /// SHA-256 of the compressed bytes.
    pub sha256: Digest32,
}

/// One state blob, such as Firecracker's vmstate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobEntry {
    /// Name the caller looks it up by.
    pub name: String,
    /// Length in bytes.
    pub len: u64,
    /// SHA-256 of the bytes.
    pub sha256: Digest32,
}

/// The decoded, validated manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    /// Page size in bytes.
    pub page_size: u32,
    /// Size of the memory file in bytes.
    pub mem_size: u64,
    /// Owner of the snapshot.
    pub owner: SnapshotOwner,
    /// Backend tag.
    pub backend: String,
    /// The backend's opaque compatibility string.
    pub compat: String,
    /// Creation time, seconds since the Unix epoch.
    pub created_at: i64,
    /// Non-zero page runs, sorted.
    pub extents: Vec<Extent>,
    /// Data frames, in order.
    pub frames: Vec<FrameEntry>,
    /// State blobs, in stream order.
    pub blobs: Vec<BlobEntry>,
}

/// A verified piece of the memory file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chunk {
    /// Offset in the memory file of `data[0]`.
    pub file_offset: u64,
    /// Whole pages, inside one extent.
    pub data: Bytes,
}

fn sha256(data: &[u8]) -> Digest32 {
    Sha256::digest(data).into()
}

fn to_usize(v: u64) -> Result<usize, PackError> {
    usize::try_from(v).map_err(|_| PackError::Bounds("length exceeds address space"))
}

// ---------------------------------------------------------------- manifest codec

struct Put(Vec<u8>);

impl Put {
    fn str(&mut self, s: &str) -> Result<(), PackError> {
        let len = u16::try_from(s.len()).map_err(|_| PackError::Bounds("string too long"))?;
        self.0.extend_from_slice(&len.to_le_bytes());
        self.0.extend_from_slice(s.as_bytes());
        Ok(())
    }
    fn count(&mut self, n: usize) -> Result<(), PackError> {
        let n = u32::try_from(n).map_err(|_| PackError::Bounds("table too long"))?;
        self.0.extend_from_slice(&n.to_le_bytes());
        Ok(())
    }
}

fn encode_manifest(m: &Manifest) -> Result<Vec<u8>, PackError> {
    let mut p = Put(Vec::new());
    p.0.extend_from_slice(&m.page_size.to_le_bytes());
    p.0.extend_from_slice(&m.mem_size.to_le_bytes());
    for s in [
        &m.owner.user_id,
        &m.owner.vm_id,
        &m.owner.snapshot_id,
        &m.backend,
        &m.compat,
    ] {
        p.str(s)?;
    }
    p.0.extend_from_slice(&m.created_at.to_le_bytes());
    p.count(m.extents.len())?;
    for e in &m.extents {
        p.0.extend_from_slice(&e.start_page.to_le_bytes());
        p.0.extend_from_slice(&e.page_count.to_le_bytes());
    }
    p.count(m.frames.len())?;
    for f in &m.frames {
        p.0.extend_from_slice(&f.uncompressed_len.to_le_bytes());
        p.0.extend_from_slice(&f.compressed_len.to_le_bytes());
        p.0.extend_from_slice(&f.sha256);
    }
    p.count(m.blobs.len())?;
    for b in &m.blobs {
        p.str(&b.name)?;
        p.0.extend_from_slice(&b.len.to_le_bytes());
        p.0.extend_from_slice(&b.sha256);
    }
    if p.0.len() > to_usize(u64::from(MANIFEST_MAX))? {
        return Err(PackError::Bounds("manifest too large"));
    }
    Ok(p.0)
}

struct Cur<'a> {
    buf: &'a [u8],
}

impl<'a> Cur<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], PackError> {
        if self.buf.len() < n {
            return Err(PackError::Malformed("manifest ends early"));
        }
        let (head, rest) = self.buf.split_at(n);
        self.buf = rest;
        Ok(head)
    }
    fn arr<const N: usize>(&mut self) -> Result<[u8; N], PackError> {
        let mut a = [0u8; N];
        a.copy_from_slice(self.take(N)?);
        Ok(a)
    }
    fn u16(&mut self) -> Result<u16, PackError> {
        Ok(u16::from_le_bytes(self.arr()?))
    }
    fn u32(&mut self) -> Result<u32, PackError> {
        Ok(u32::from_le_bytes(self.arr()?))
    }
    fn u64(&mut self) -> Result<u64, PackError> {
        Ok(u64::from_le_bytes(self.arr()?))
    }
    fn str(&mut self) -> Result<String, PackError> {
        let len = usize::from(self.u16()?);
        String::from_utf8(self.take(len)?.to_vec())
            .map_err(|_| PackError::Malformed("string is not UTF-8"))
    }
    /// A table length, refused when the rest of the manifest cannot hold that many entries.
    fn count(&mut self, min_entry: usize) -> Result<usize, PackError> {
        let n = to_usize(u64::from(self.u32()?))?;
        if n.checked_mul(min_entry).is_none_or(|b| b > self.buf.len()) {
            return Err(PackError::Malformed("table longer than the manifest"));
        }
        Ok(n)
    }
}

fn parse_manifest(buf: &[u8]) -> Result<Manifest, PackError> {
    let mut c = Cur { buf };
    let page_size = c.u32()?;
    let mem_size = c.u64()?;
    let owner = SnapshotOwner {
        user_id: c.str()?,
        vm_id: c.str()?,
        snapshot_id: c.str()?,
    };
    let backend = c.str()?;
    let compat = c.str()?;
    let created_at = i64::from_le_bytes(c.arr()?);
    let n = c.count(16)?;
    let mut extents = Vec::with_capacity(n);
    for _ in 0..n {
        extents.push(Extent {
            start_page: c.u64()?,
            page_count: c.u64()?,
        });
    }
    let n = c.count(40)?;
    let mut frames = Vec::with_capacity(n);
    for _ in 0..n {
        frames.push(FrameEntry {
            uncompressed_len: c.u32()?,
            compressed_len: c.u32()?,
            sha256: c.arr()?,
        });
    }
    let n = c.count(42)?;
    let mut blobs = Vec::with_capacity(n);
    for _ in 0..n {
        blobs.push(BlobEntry {
            name: c.str()?,
            len: c.u64()?,
            sha256: c.arr()?,
        });
    }
    Ok(Manifest {
        page_size,
        mem_size,
        owner,
        backend,
        compat,
        created_at,
        extents,
        frames,
        blobs,
    })
}

/// Checks every table against the limits, before the reader allocates from any of them.
fn validate(m: &Manifest) -> Result<(), PackError> {
    if m.page_size != PAGE_SIZE {
        return Err(PackError::Bounds("unsupported page size"));
    }
    let page = u64::from(m.page_size);
    if !m.mem_size.is_multiple_of(page) {
        return Err(PackError::Bounds(
            "memory size is not a whole number of pages",
        ));
    }
    let total_pages = m.mem_size / page;
    let mut next_free = 0u64;
    let mut pages = 0u64;
    for e in &m.extents {
        let end = e.start_page.checked_add(e.page_count);
        if e.page_count == 0 || e.start_page < next_free || end.is_none_or(|v| v > total_pages) {
            return Err(PackError::Bounds("extent table"));
        }
        next_free = e.start_page + e.page_count;
        pages += e.page_count;
    }
    let mut frame_bytes = 0u64;
    for f in &m.frames {
        if f.uncompressed_len == 0
            || f.uncompressed_len > FRAME_MAX
            || u64::from(f.uncompressed_len) % page != 0
            || f.compressed_len == 0
            || f.compressed_len > COMPRESSED_MAX
        {
            return Err(PackError::Bounds("frame table"));
        }
        frame_bytes += u64::from(f.uncompressed_len);
    }
    if frame_bytes != pages * page {
        return Err(PackError::Bounds("frame lengths do not match the extents"));
    }
    let mut names = std::collections::HashSet::new();
    for b in &m.blobs {
        if b.len > BLOB_MAX || !names.insert(b.name.as_str()) {
            return Err(PackError::Bounds("state blob table"));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- writer

/// Output of the first pass: everything the manifest needs, with the frames in the spool file.
struct Spooled {
    mem_size: u64,
    extents: Vec<Extent>,
    frames: Vec<FrameEntry>,
    nonzero_pages: u64,
    spool_len: u64,
}

struct Spooler {
    out: std::fs::File,
    frame: Vec<u8>,
    frame_max: usize,
    frames: Vec<FrameEntry>,
    spool_len: u64,
}

impl Spooler {
    fn push_page(&mut self, page: &[u8]) -> Result<(), PackError> {
        self.frame.extend_from_slice(page);
        if self.frame.len() >= self.frame_max {
            self.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<(), PackError> {
        if self.frame.is_empty() {
            return Ok(());
        }
        let packed = zstd::bulk::compress(&self.frame, ZSTD_LEVEL)?;
        let entry = FrameEntry {
            uncompressed_len: u32::try_from(self.frame.len())
                .map_err(|_| PackError::Bounds("frame too large"))?,
            compressed_len: u32::try_from(packed.len())
                .map_err(|_| PackError::Bounds("frame too large"))?,
            sha256: sha256(&packed),
        };
        self.out.write_all(&packed)?;
        self.spool_len += u64::from(entry.compressed_len);
        self.frames.push(entry);
        self.frame.clear();
        Ok(())
    }
}

/// First pass: zero-scan `mem` and compress its non-zero pages into frames in `spool`.
/// The spool is removed again if the pass fails.
fn spool_frames(mem: &Path, spool: &Path, frame_max: usize) -> Result<Spooled, PackError> {
    let file = std::fs::File::open(mem)?;
    // `create_new` refuses an existing path, a symlink included; the mode keeps guest RAM
    // contents private to the runtime user.
    let out = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(spool)?;
    scan(file, out, frame_max).inspect_err(|_| {
        let _ = std::fs::remove_file(spool);
    })
}

fn scan(
    mut file: std::fs::File,
    out: std::fs::File,
    frame_max: usize,
) -> Result<Spooled, PackError> {
    let mem_size = file.metadata()?.len();
    if mem_size % u64::from(PAGE_SIZE) != 0 {
        return Err(PackError::Bounds(
            "memory file is not a whole number of pages",
        ));
    }
    let mut sp = Spooler {
        out,
        frame: Vec::with_capacity(frame_max),
        frame_max,
        frames: Vec::new(),
        spool_len: 0,
    };
    let page = usize::try_from(PAGE_SIZE).map_err(|_| PackError::Bounds("page size"))?;
    let zero = vec![0u8; page];
    let mut buf = vec![0u8; SCAN_BUF];
    let mut extents: Vec<Extent> = Vec::new();
    let mut nonzero_pages = 0u64;
    let mut page_no = 0u64;
    let mut left = mem_size;
    while left > 0 {
        let n = to_usize(left.min(SCAN_BUF as u64))?;
        file.read_exact(&mut buf[..n])?;
        left -= n as u64;
        for p in buf[..n].chunks_exact(page) {
            if p != zero.as_slice() {
                match extents.last_mut() {
                    Some(e) if e.start_page + e.page_count == page_no => e.page_count += 1,
                    _ => extents.push(Extent {
                        start_page: page_no,
                        page_count: 1,
                    }),
                }
                nonzero_pages += 1;
                sp.push_page(p)?;
            }
            page_no += 1;
        }
    }
    sp.flush()?;
    sp.out.sync_all()?;
    Ok(Spooled {
        mem_size,
        extents,
        frames: sp.frames,
        nonzero_pages,
        spool_len: sp.spool_len,
    })
}

/// Removes the spool file when the write ends, however it ends.
struct SpoolGuard(PathBuf);

impl Drop for SpoolGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn read_blobs(state: &[(&str, &Path)]) -> Result<(Vec<BlobEntry>, Vec<Vec<u8>>), PackError> {
    let mut entries = Vec::new();
    let mut data = Vec::new();
    for (name, path) in state {
        if name.is_empty() || entries.iter().any(|e: &BlobEntry| e.name == *name) {
            return Err(PackError::Bounds("state blob name"));
        }
        let len = tokio::fs::metadata(path).await?.len();
        if len > BLOB_MAX {
            return Err(PackError::Bounds("state blob too large"));
        }
        let bytes = tokio::fs::read(path).await?;
        if bytes.len() as u64 > BLOB_MAX {
            return Err(PackError::Bounds("state blob too large"));
        }
        entries.push(BlobEntry {
            name: (*name).to_owned(),
            len: bytes.len() as u64,
            sha256: sha256(&bytes),
        });
        data.push(bytes);
    }
    Ok((entries, data))
}

/// Writes the pack of the memory file `mem` and the state files `state` to `out`.
///
/// `spool` must not exist; it is created with mode 0600 and removed before this returns.
///
/// # Errors
/// [`PackError::Io`] when a file or `out` fails, [`PackError::Bounds`] when an input is not
/// representable (memory file not a whole number of pages, state blob over [`BLOB_MAX`]).
pub async fn write_pack(
    mem: &Path,
    state: &[(&str, &Path)],
    meta: &PackMeta,
    spool: &Path,
    out: impl AsyncWrite + Unpin,
) -> Result<PackSummary, PackError> {
    write_pack_with(mem, state, meta, spool, out, FRAME_MAX).await
}

async fn write_pack_with(
    mem: &Path,
    state: &[(&str, &Path)],
    meta: &PackMeta,
    spool: &Path,
    mut out: impl AsyncWrite + Unpin,
    frame_max: u32,
) -> Result<PackSummary, PackError> {
    let (blobs, blob_data) = read_blobs(state).await?;
    let (mem_path, spool_path) = (mem.to_owned(), spool.to_owned());
    let frame_max = to_usize(u64::from(frame_max.min(FRAME_MAX)))?;
    let spooled =
        tokio::task::spawn_blocking(move || spool_frames(&mem_path, &spool_path, frame_max))
            .await
            .map_err(|e| PackError::Io(std::io::Error::other(e)))??;
    let _guard = SpoolGuard(spool.to_owned());
    let manifest = Manifest {
        page_size: PAGE_SIZE,
        mem_size: spooled.mem_size,
        owner: meta.owner.clone(),
        backend: meta.backend.to_owned(),
        compat: meta.compat.clone(),
        created_at: meta.created_at,
        extents: spooled.extents,
        frames: spooled.frames,
        blobs,
    };
    let manifest_bytes = encode_manifest(&manifest)?;
    let manifest_sha256 = sha256(&manifest_bytes);
    let mut header = Vec::with_capacity(HEADER_FIXED);
    header.extend_from_slice(&MAGIC);
    header.extend_from_slice(&FORMAT_MAJOR.to_le_bytes());
    header.extend_from_slice(&FORMAT_MINOR.to_le_bytes());
    header.extend_from_slice(&u32::try_from(HEADER_FIXED).unwrap_or(0).to_le_bytes());
    header.extend_from_slice(&PAGE_SIZE.to_le_bytes());
    header.extend_from_slice(&manifest.mem_size.to_le_bytes());
    let manifest_len =
        u32::try_from(manifest_bytes.len()).map_err(|_| PackError::Bounds("manifest too large"))?;
    header.extend_from_slice(&manifest_len.to_le_bytes());
    header.extend_from_slice(&manifest_sha256);
    let mut bytes = (header.len() + manifest_bytes.len()) as u64;
    out.write_all(&header).await?;
    out.write_all(&manifest_bytes).await?;
    for blob in &blob_data {
        out.write_all(blob).await?;
        bytes += blob.len() as u64;
    }
    let spool_file = tokio::fs::File::open(spool).await?;
    let copied = tokio::io::copy(&mut spool_file.take(spooled.spool_len), &mut out).await?;
    if copied != spooled.spool_len {
        return Err(PackError::Truncated);
    }
    out.flush().await?;
    Ok(PackSummary {
        bytes: bytes + copied,
        manifest_sha256,
        nonzero_pages: spooled.nonzero_pages,
        extents: u32::try_from(manifest.extents.len()).unwrap_or(u32::MAX),
    })
}

// ---------------------------------------------------------------- reader

/// Streams a pack, yielding only verified bytes: state blobs first, then memory chunks.
#[derive(Debug)]
pub struct PackReader<R> {
    r: R,
    manifest: Manifest,
    next_blob: usize,
    next_frame: usize,
    extent: usize,
    extent_page: u64,
    queue: VecDeque<Chunk>,
    poisoned: bool,
}

async fn read_exact<R: AsyncRead + Unpin>(r: &mut R, buf: &mut [u8]) -> Result<(), PackError> {
    r.read_exact(buf).await.map(|_| ()).map_err(PackError::from)
}

async fn read_vec<R: AsyncRead + Unpin>(r: &mut R, len: u64) -> Result<Vec<u8>, PackError> {
    // `take` + `read_to_end` grows with what actually arrives, so a lying length cannot make
    // a short stream allocate the full size.
    let mut v = Vec::new();
    r.take(len).read_to_end(&mut v).await?;
    if v.len() as u64 != len {
        return Err(PackError::Truncated);
    }
    Ok(v)
}

impl<R: AsyncRead + Unpin> PackReader<R> {
    /// Reads and verifies the header and manifest.
    ///
    /// `expected_sha256` is the manifest digest the writer returned and the caller stored;
    /// `owner` is who the caller expects the snapshot to belong to.
    ///
    /// # Errors
    /// `BadMagic`, `UnsupportedMajor`, `ManifestDigest`, `OwnerMismatch`, `Truncated`,
    /// `Bounds` or `Malformed`, before any byte of memory is yielded.
    pub async fn open(
        mut r: R,
        expected_sha256: Digest32,
        owner: &SnapshotOwner,
    ) -> Result<Self, PackError> {
        let mut head = [0u8; HEADER_FIXED];
        // The magic is checked first so a short foreign file is `BadMagic`, not `Truncated`.
        read_exact(&mut r, &mut head[..MAGIC.len()]).await?;
        if head[..MAGIC.len()] != MAGIC {
            return Err(PackError::BadMagic);
        }
        read_exact(&mut r, &mut head[MAGIC.len()..]).await?;
        let mut c = Cur { buf: &head };
        c.arr::<4>()?;
        let major = c.u16()?;
        if major != FORMAT_MAJOR {
            return Err(PackError::UnsupportedMajor(major));
        }
        let _minor = c.u16()?;
        let header_len = c.u32()?;
        let page_size = c.u32()?;
        let mem_size = c.u64()?;
        let manifest_len = c.u32()?;
        let digest: Digest32 = c.arr()?;
        if usize::try_from(header_len).is_ok_and(|n| n < HEADER_FIXED) || header_len > HEADER_MAX {
            return Err(PackError::Bounds("header length"));
        }
        if manifest_len == 0 || manifest_len > MANIFEST_MAX {
            return Err(PackError::Bounds("manifest length"));
        }
        let pad = u64::from(header_len) - HEADER_FIXED as u64;
        read_vec(&mut r, pad).await?;
        if digest != expected_sha256 {
            return Err(PackError::ManifestDigest);
        }
        let bytes = read_vec(&mut r, u64::from(manifest_len)).await?;
        if sha256(&bytes) != expected_sha256 {
            return Err(PackError::ManifestDigest);
        }
        let manifest = parse_manifest(&bytes)?;
        if manifest.owner != *owner {
            return Err(PackError::OwnerMismatch);
        }
        if manifest.page_size != page_size || manifest.mem_size != mem_size {
            return Err(PackError::Bounds("header disagrees with the manifest"));
        }
        validate(&manifest)?;
        Ok(Self {
            r,
            manifest,
            next_blob: 0,
            next_frame: 0,
            extent: 0,
            extent_page: 0,
            queue: VecDeque::new(),
            poisoned: false,
        })
    }

    /// The verified manifest.
    #[must_use]
    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    /// Returns the state blob `name`, verified. Blobs arrive in manifest order: those before
    /// `name` are read, verified and dropped, and a blob cannot be asked for twice.
    ///
    /// # Errors
    /// `MissingBlob` when `name` is absent or already passed, `BlobDigest`, `Truncated`.
    pub async fn state_blob(&mut self, name: &str) -> Result<Bytes, PackError> {
        self.guard()?;
        if self.next_frame > 0 || !self.queue.is_empty() {
            return Err(PackError::MissingBlob(name.to_owned()));
        }
        let found = self.manifest.blobs[self.next_blob..]
            .iter()
            .any(|b| b.name == name);
        if !found {
            return Err(PackError::MissingBlob(name.to_owned()));
        }
        loop {
            let got = self.read_next_blob().await;
            match got {
                Ok((entry, data)) if entry.name == name => return Ok(data),
                Ok(_) => {}
                Err(e) => return Err(self.poison(e)),
            }
        }
    }

    /// The next verified piece of the memory file, or `None` after the last. Pieces come in
    /// ascending file order and never overlap. Blobs not asked for are read and checked first.
    ///
    /// # Errors
    /// `FrameDigest`, `BlobDigest`, `Truncated`, `Decompress`; no chunk of a failing frame is
    /// yielded.
    pub async fn next_chunk(&mut self) -> Result<Option<Chunk>, PackError> {
        self.guard()?;
        let result = self.advance().await;
        result.map_err(|e| self.poison(e))
    }

    fn guard(&self) -> Result<(), PackError> {
        if self.poisoned {
            Err(PackError::Poisoned)
        } else {
            Ok(())
        }
    }

    fn poison(&mut self, e: PackError) -> PackError {
        self.poisoned = true;
        e
    }

    async fn read_next_blob(&mut self) -> Result<(BlobEntry, Bytes), PackError> {
        let entry = self.manifest.blobs[self.next_blob].clone();
        let data = read_vec(&mut self.r, entry.len).await?;
        if sha256(&data) != entry.sha256 {
            return Err(PackError::BlobDigest { name: entry.name });
        }
        self.next_blob += 1;
        Ok((entry, Bytes::from(data)))
    }

    async fn advance(&mut self) -> Result<Option<Chunk>, PackError> {
        while self.next_blob < self.manifest.blobs.len() {
            self.read_next_blob().await?;
        }
        while self.queue.is_empty() {
            if self.next_frame >= self.manifest.frames.len() {
                return Ok(None);
            }
            self.load_frame().await?;
        }
        Ok(self.queue.pop_front())
    }

    async fn load_frame(&mut self) -> Result<(), PackError> {
        let index = self.next_frame;
        let entry = self.manifest.frames[index].clone();
        let packed = read_vec(&mut self.r, u64::from(entry.compressed_len)).await?;
        if sha256(&packed) != entry.sha256 {
            return Err(PackError::FrameDigest { index });
        }
        let want = to_usize(u64::from(entry.uncompressed_len))?;
        let data = zstd::bulk::decompress(&packed, want)
            .ok()
            .filter(|d| d.len() == want)
            .ok_or(PackError::Decompress { index })?;
        self.split_into_chunks(&Bytes::from(data))?;
        self.next_frame += 1;
        Ok(())
    }

    /// Cuts one frame at extent boundaries so every chunk is contiguous in the memory file.
    fn split_into_chunks(&mut self, data: &Bytes) -> Result<(), PackError> {
        let page = to_usize(u64::from(self.manifest.page_size))?;
        let mut pos = 0usize;
        while pos < data.len() {
            let ext = *self
                .manifest
                .extents
                .get(self.extent)
                .ok_or(PackError::Bounds("frame data beyond the extents"))?;
            let room = to_usize(ext.page_count - self.extent_page)?;
            let pages = room.min((data.len() - pos) / page);
            let end = pos + pages * page;
            let first = ext.start_page + self.extent_page;
            self.queue.push_back(Chunk {
                file_offset: first * u64::from(self.manifest.page_size),
                data: data.slice(pos..end),
            });
            pos = end;
            self.extent_page += pages as u64;
            if self.extent_page == ext.page_count {
                self.extent += 1;
                self.extent_page = 0;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;

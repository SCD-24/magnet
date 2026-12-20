use std::collections::VecDeque;
use std::fmt;
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use bytes::Bytes;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const PAGE_SIZE: u32 = 4096;
pub const FRAME_MAX: u32 = 4 << 20;
pub const MANIFEST_MAX: u32 = 16 << 20;
pub const BLOB_MAX: u64 = 64 << 20;

const MAGIC: [u8; 4] = *b"MPK2";
const FORMAT_MAJOR: u16 = 2;
const FORMAT_MINOR: u16 = 0;
const HEADER_FIXED: usize = 60;
const HEADER_MAX: u32 = 4096;
const COMPRESSED_MAX: u32 = FRAME_MAX + (FRAME_MAX >> 8) + 1024;
const SCAN_BUF: usize = 1 << 20;
const ZSTD_LEVEL: i32 = 1;

type Digest32 = [u8; 32];

#[derive(Debug)]
pub enum PackError {
    BadMagic,
    UnsupportedMajor(u16),
    ManifestDigest,
    OwnerMismatch,
    FrameDigest { index: usize },
    BlobDigest { name: String },
    Truncated,
    Bounds(&'static str),
    Malformed(&'static str),
    Decompress { index: usize },
    MissingBlob(String),
    Poisoned,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotOwner {
    pub user_id: String,
    pub vm_id: String,
    pub snapshot_id: String,
}

#[derive(Debug, Clone)]
pub struct PackMeta {
    pub owner: SnapshotOwner,
    pub backend: &'static str,
    pub compat: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackSummary {
    pub bytes: u64,
    pub manifest_sha256: Digest32,
    pub nonzero_pages: u64,
    pub extents: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Extent {
    pub start_page: u64,
    pub page_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameEntry {
    pub uncompressed_len: u32,
    pub compressed_len: u32,
    pub sha256: Digest32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobEntry {
    pub name: String,
    pub len: u64,
    pub sha256: Digest32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    pub page_size: u32,
    pub mem_size: u64,
    pub owner: SnapshotOwner,
    pub backend: String,
    pub compat: String,
    pub created_at: i64,
    pub extents: Vec<Extent>,
    pub frames: Vec<FrameEntry>,
    pub blobs: Vec<BlobEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chunk {
    pub file_offset: u64,
    pub data: Bytes,
}

fn sha256(data: &[u8]) -> Digest32 {
    Sha256::digest(data).into()
}

fn to_usize(v: u64) -> Result<usize, PackError> {
    usize::try_from(v).map_err(|_| PackError::Bounds("length exceeds address space"))
}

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

fn spool_frames(mem: &Path, spool: &Path, frame_max: usize) -> Result<Spooled, PackError> {
    let file = std::fs::File::open(mem)?;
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
    let mut v = Vec::new();
    r.take(len).read_to_end(&mut v).await?;
    if v.len() as u64 != len {
        return Err(PackError::Truncated);
    }
    Ok(v)
}

impl<R: AsyncRead + Unpin> PackReader<R> {
    pub async fn open(
        mut r: R,
        expected_sha256: Digest32,
        owner: &SnapshotOwner,
    ) -> Result<Self, PackError> {
        let mut head = [0u8; HEADER_FIXED];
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

    #[must_use]
    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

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

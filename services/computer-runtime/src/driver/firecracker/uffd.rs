//! The userfaultfd page server for a Firecracker snapshot restore, first slice (SCD-24/magnet#3).
//!
//! Firecracker's `Uffd` memory backend connects to a Unix socket, sends the guest memory layout
//! as JSON and passes the userfaultfd over `SCM_RIGHTS`. The page server then fills guest memory
//! from an MPK2 pack ([`crate::snapshot_pack`]) instead of from a memory file:
//!
//! - a page the pack does not list (a **zero page**) is installed with `UFFDIO_ZEROPAGE`;
//! - a page the pack holds (a **data page**) is installed with `UFFDIO_COPY` as its chunk arrives.
//!
//! This slice is the logic around the kernel calls, and the kernel calls behind a small trait:
//!
//! - [`recv_handshake`] / [`parse_regions`]: the layout and the fd, validated;
//! - [`Layout`]: maps memory-file offsets (pack chunks) to host addresses (UFFD regions);
//! - [`PageServer`]: the planner. It drives a [`Uffd`] from the pack stream, serves pending faults
//!   before anything else, and accounts every page of the layout exactly once;
//! - [`KernelUffd`]: the real ioctls behind [`Uffd`].
//!
//! Not in this slice: the poll loop that wakes on the uffd fd while the pack is still being
//! fetched (so [`PageServer::run`] serves faults only between chunks), lazy mode, balloon
//! (`UFFD_EVENT_REMOVE` is counted and ignored), and the wiring into restore (#6).
//!
//! # Zero pages
//!
//! [`ZeroFill::OnFault`] (the spike's behaviour) installs a zero run only when the guest faults on
//! it, so a restored VM never materialises memory it does not touch; [`ZeroFill::Eager`] installs
//! every remaining zero page once the data is in.
//!
//! # Errors
//!
//! Every failure, whether a bad handshake, a pack that does not verify, a chunk that does not fit
//! the layout or a kernel call that fails, ends the call with a [`UffdError`] the driver can see.
//! Nothing is retried and no page is installed twice.

use std::collections::BTreeSet;
use std::fmt;
use std::io::Read;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;

use serde_json::Value;
use tokio::io::AsyncRead;

use crate::snapshot_pack::{Chunk, Extent, PackError, PackReader, PAGE_SIZE};

/// Largest handshake message accepted.
pub const HANDSHAKE_MAX: usize = 64 << 10;
/// Most memory regions a handshake may list.
pub const REGIONS_MAX: usize = 128;
/// Most pages in one `ZEROPAGE` run.
pub const ZERO_RUN_MAX_PAGES: u64 = 64;
/// Most pages in one `COPY` call.
pub const COPY_MAX_PAGES: u64 = 256;
/// Most pages all regions together may hold (1 TiB of 4 KiB pages), so the accounting is bounded.
const PAGES_MAX: u64 = 1 << 28;
const PAGE: u64 = PAGE_SIZE as u64;

/// Why the page server stopped. All variants end the restore; the driver treats the snapshot as
/// unusable and tears the VM down.
#[derive(Debug)]
pub enum UffdError {
    /// The handshake message is not what Firecracker sends.
    Handshake(&'static str),
    /// A field of the handshake layout is missing or not a number.
    HandshakeField(&'static str),
    /// The regions, or the regions and the pack, do not form a usable layout.
    Layout(&'static str),
    /// A page would be installed twice, or never: the pack and the layout disagree.
    Accounting(&'static str),
    /// The pack failed verification or ended early.
    Pack(PackError),
    /// A kernel call failed.
    Os {
        /// The failing call.
        op: &'static str,
        /// The `errno`.
        errno: i32,
    },
    /// Reading the handshake socket failed.
    Io(std::io::Error),
}

impl fmt::Display for UffdError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Handshake(what) => write!(f, "uffd handshake: {what}"),
            Self::HandshakeField(name) => {
                write!(
                    f,
                    "uffd handshake: region field {name:?} missing or not a number"
                )
            }
            Self::Layout(what) => write!(f, "uffd layout: {what}"),
            Self::Accounting(what) => write!(f, "uffd page accounting: {what}"),
            Self::Pack(e) => write!(f, "uffd pack: {e}"),
            Self::Os { op, errno } => {
                write!(f, "{op}: {}", std::io::Error::from_raw_os_error(*errno))
            }
            Self::Io(e) => write!(f, "uffd handshake i/o: {e}"),
        }
    }
}

impl std::error::Error for UffdError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Pack(e) => Some(e),
            Self::Io(e) => Some(e),
            _ => None,
        }
    }
}

impl From<PackError> for UffdError {
    fn from(e: PackError) -> Self {
        Self::Pack(e)
    }
}

impl From<std::io::Error> for UffdError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

// ---------------------------------------------------------------------------- handshake

/// One guest memory region: `size` bytes at host address `base`, backed by the memory file from
/// `offset` on. Firecracker's `GuestRegionUffdMapping`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Region {
    /// Host virtual address of the first byte.
    pub base: u64,
    /// Size in bytes.
    pub size: u64,
    /// Offset of the region's first byte in the memory file.
    pub offset: u64,
}

impl Region {
    fn end(&self) -> u64 {
        self.base + self.size
    }

    fn file_end(&self) -> u64 {
        self.offset + self.size
    }
}

/// What Firecracker sends: the layout and the userfaultfd.
#[derive(Debug)]
pub struct Handshake {
    /// The guest memory regions, validated by [`check_regions`].
    pub regions: Vec<Region>,
    /// The userfaultfd (close-on-exec). The caller owns it.
    pub uffd: OwnedFd,
}

/// Checks one region and all regions together: aligned, non-empty, no arithmetic overflow, and no
/// two regions overlapping in host address or in the memory file.
///
/// # Errors
/// [`UffdError::Layout`] naming the first rule broken.
pub fn check_regions(regions: &[Region]) -> Result<(), UffdError> {
    if regions.is_empty() || regions.len() > REGIONS_MAX {
        return Err(UffdError::Layout("region count out of range"));
    }
    let mut pages = 0u64;
    for r in regions {
        if r.size == 0 || r.size % PAGE != 0 {
            return Err(UffdError::Layout(
                "region size is not a whole number of pages",
            ));
        }
        if r.base % PAGE != 0 || r.offset % PAGE != 0 {
            return Err(UffdError::Layout("region is not page aligned"));
        }
        if r.base.checked_add(r.size).is_none() || r.offset.checked_add(r.size).is_none() {
            return Err(UffdError::Layout("region wraps the address space"));
        }
        pages += r.size / PAGE;
        if pages > PAGES_MAX {
            return Err(UffdError::Layout("regions hold too many pages"));
        }
    }
    let mut by_host = regions.to_vec();
    by_host.sort_by_key(|r| r.base);
    if by_host.windows(2).any(|w| w[0].end() > w[1].base) {
        return Err(UffdError::Layout("regions overlap in host address"));
    }
    by_host.sort_by_key(|r| r.offset);
    if by_host.windows(2).any(|w| w[0].file_end() > w[1].offset) {
        return Err(UffdError::Layout("regions overlap in the memory file"));
    }
    Ok(())
}

fn field(o: &serde_json::Map<String, Value>, name: &'static str) -> Result<u64, UffdError> {
    o.get(name)
        .and_then(Value::as_u64)
        .ok_or(UffdError::HandshakeField(name))
}

fn region_from_json(v: &Value) -> Result<Region, UffdError> {
    let o = v
        .as_object()
        .ok_or(UffdError::Handshake("a region is not an object"))?;
    // Firecracker names the page size `page_size` (bytes, newer) or `page_size_kib` (older).
    // Anything but 4 KiB pages (hugepages) is not supported by this server.
    let bad_page_size = match (o.get("page_size"), o.get("page_size_kib")) {
        (Some(v), _) => v.as_u64() != Some(PAGE),
        // Firecracker documents `page_size_kib` as deprecated and, despite the name, filled
        // with bytes; a value in KiB is accepted too.
        (None, Some(v)) => !matches!(v.as_u64(), Some(n) if n == PAGE || n == PAGE / 1024),
        (None, None) => false,
    };
    if bad_page_size {
        return Err(UffdError::Handshake("only 4 KiB pages are supported"));
    }
    Ok(Region {
        base: field(o, "base_host_virt_addr")?,
        size: field(o, "size")?,
        offset: field(o, "offset")?,
    })
}

fn regions_from_value(v: &Value) -> Result<Vec<Region>, UffdError> {
    let list = v
        .as_array()
        .ok_or(UffdError::Handshake("the layout is not a JSON array"))?;
    if list.len() > REGIONS_MAX {
        return Err(UffdError::Layout("region count out of range"));
    }
    let regions = list
        .iter()
        .map(region_from_json)
        .collect::<Result<Vec<_>, _>>()?;
    check_regions(&regions)?;
    Ok(regions)
}

/// Parses and validates the layout JSON Firecracker sends.
///
/// # Errors
/// [`UffdError::Handshake`], [`UffdError::HandshakeField`] or [`UffdError::Layout`].
pub fn parse_regions(json: &[u8]) -> Result<Vec<Region>, UffdError> {
    let v: Value = serde_json::from_slice(json).map_err(|e| {
        UffdError::Handshake(if e.is_eof() {
            "the layout is truncated"
        } else {
            "the layout is not JSON"
        })
    })?;
    regions_from_value(&v)
}

/// Words of ancillary buffer: room for the header and four fds, 8-byte aligned.
const CMSG_WORDS: usize = 8;

/// Every fd in the message's `SCM_RIGHTS` data, owned so that none leaks on any later error.
fn take_fds(msg: &libc::msghdr) -> Vec<OwnedFd> {
    let mut fds = Vec::new();
    // SAFETY: `msg` was filled in by a successful `recvmsg` whose control buffer outlives this
    // call; the `CMSG_*` macros only walk within `msg_control`/`msg_controllen`. Each fd in an
    // `SCM_RIGHTS` payload is a fresh descriptor the kernel installed in this process.
    unsafe {
        let mut cm = libc::CMSG_FIRSTHDR(msg);
        while !cm.is_null() {
            if (*cm).cmsg_level == libc::SOL_SOCKET && (*cm).cmsg_type == libc::SCM_RIGHTS {
                let bytes = (*cm).cmsg_len as usize - libc::CMSG_LEN(0) as usize;
                let data = libc::CMSG_DATA(cm);
                for i in 0..bytes / size_of::<RawFd>() {
                    let fd =
                        std::ptr::read_unaligned(data.add(i * size_of::<RawFd>()).cast::<RawFd>());
                    fds.push(OwnedFd::from_raw_fd(fd));
                }
            }
            cm = libc::CMSG_NXTHDR(msg, cm);
        }
    }
    fds
}

/// Reads the first message of the socket: the layout JSON and exactly one fd.
///
/// A stream socket may split the JSON; the rest is read until it parses, up to
/// [`HANDSHAKE_MAX`]. Set a read timeout on `sock` first, or a silent peer blocks the caller
/// forever. Extra fds are closed and rejected.
///
/// # Errors
/// [`UffdError::Handshake`] (no fd, several fds, truncated ancillary data, peer closed, message
/// too large), the errors of [`parse_regions`], or [`UffdError::Io`].
pub fn recv_handshake(sock: &UnixStream) -> Result<Handshake, UffdError> {
    let mut buf = vec![0u8; HANDSHAKE_MAX + 1];
    let mut control = [0u64; CMSG_WORDS];
    let mut iov = libc::iovec {
        iov_base: buf.as_mut_ptr().cast(),
        iov_len: buf.len(),
    };
    // SAFETY: an all-zero `msghdr` is valid (null pointers, zero lengths).
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &raw mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control.as_mut_ptr().cast();
    msg.msg_controllen = size_of_val(&control) as _;
    let got = loop {
        // SAFETY: `msg` points at `iov` and `control`, which are alive and sized as declared.
        let n = unsafe { libc::recvmsg(sock.as_raw_fd(), &raw mut msg, libc::MSG_CMSG_CLOEXEC) };
        if n >= 0 {
            break n.unsigned_abs();
        }
        let e = std::io::Error::last_os_error();
        if e.kind() != std::io::ErrorKind::Interrupted {
            return Err(e.into());
        }
    };
    let mut fds = take_fds(&msg);
    if msg.msg_flags & libc::MSG_CTRUNC != 0 {
        return Err(UffdError::Handshake("ancillary data truncated"));
    }
    if got == 0 {
        return Err(UffdError::Handshake(
            "peer closed before sending the layout",
        ));
    }
    let uffd = match (fds.pop(), fds.is_empty()) {
        (Some(fd), true) => fd,
        (None, _) => return Err(UffdError::Handshake("no userfaultfd was passed")),
        (Some(_), false) => return Err(UffdError::Handshake("more than one fd was passed")),
    };
    buf.truncate(got);
    let mut reader = sock;
    loop {
        match serde_json::from_slice::<Value>(&buf) {
            Ok(v) => {
                return Ok(Handshake {
                    regions: regions_from_value(&v)?,
                    uffd,
                })
            }
            Err(e) if e.is_eof() && buf.len() <= HANDSHAKE_MAX => {
                let mut more = vec![0u8; HANDSHAKE_MAX + 1 - buf.len()];
                let n = reader.read(&mut more)?;
                if n == 0 {
                    return Err(UffdError::Handshake("the layout is truncated"));
                }
                buf.extend_from_slice(&more[..n]);
            }
            Err(e) if e.is_eof() => return Err(UffdError::Handshake("the layout is too large")),
            Err(_) => return Err(UffdError::Handshake("the layout is not JSON")),
        }
    }
}

// ---------------------------------------------------------------------------- layout

/// A run of file pages inside one region.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Seg {
    region: usize,
    host: u64,
    file_offset: u64,
    len: u64,
}

/// The regions and the pack's data extents, with the lookups the planner needs.
#[derive(Debug, Clone)]
pub struct Layout {
    /// Sorted by host address.
    regions: Vec<Region>,
    /// Indexes into `regions`, sorted by file offset.
    by_file: Vec<usize>,
    /// First global page index of each region.
    first_page: Vec<u64>,
    total_pages: u64,
    extents: Vec<Extent>,
    data_pages: u64,
}

impl Layout {
    /// Builds the layout and checks that every page of every extent lies in a region.
    ///
    /// # Errors
    /// [`UffdError::Layout`] when the regions are invalid ([`check_regions`]), the extents are
    /// not sorted and disjoint, or an extent has a page no region maps.
    pub fn new(mut regions: Vec<Region>, extents: &[Extent]) -> Result<Self, UffdError> {
        check_regions(&regions)?;
        regions.sort_by_key(|r| r.base);
        let mut by_file: Vec<usize> = (0..regions.len()).collect();
        by_file.sort_by_key(|&i| regions[i].offset);
        let mut first_page = Vec::with_capacity(regions.len());
        let mut total_pages = 0;
        for r in &regions {
            first_page.push(total_pages);
            total_pages += r.size / PAGE;
        }
        let mut layout = Self {
            regions,
            by_file,
            first_page,
            total_pages,
            extents: extents.to_vec(),
            data_pages: 0,
        };
        let mut next_free = 0u64;
        for e in extents {
            let end = e
                .start_page
                .checked_add(e.page_count)
                .filter(|_| e.page_count > 0);
            let end = end.ok_or(UffdError::Layout("empty or wrapping extent"))?;
            if e.start_page < next_free {
                return Err(UffdError::Layout("extents are not sorted and disjoint"));
            }
            next_free = end;
            layout.segments(e.start_page * PAGE, e.page_count * PAGE)?;
            layout.data_pages += e.page_count;
        }
        Ok(layout)
    }

    /// Pages in all regions.
    #[must_use]
    pub fn total_pages(&self) -> u64 {
        self.total_pages
    }

    /// Pages the pack holds (non-zero pages).
    #[must_use]
    pub fn data_pages(&self) -> u64 {
        self.data_pages
    }

    /// The region holding host address `addr`, and the page's global index.
    fn locate_host(&self, addr: u64) -> Option<(usize, u64)> {
        let i = self
            .regions
            .partition_point(|r| r.base <= addr)
            .checked_sub(1)?;
        let r = self.regions[i];
        (addr < r.end()).then(|| (i, self.first_page[i] + (addr - r.base) / PAGE))
    }

    fn region_by_file(&self, off: u64) -> Option<usize> {
        let k = self
            .by_file
            .partition_point(|&i| self.regions[i].offset <= off)
            .checked_sub(1)?;
        let i = self.by_file[k];
        (off < self.regions[i].file_end()).then_some(i)
    }

    /// Splits the file range into runs inside one region each.
    fn segments(&self, mut off: u64, len: u64) -> Result<Vec<Seg>, UffdError> {
        let end = off
            .checked_add(len)
            .ok_or(UffdError::Layout("file range wraps"))?;
        let mut out = Vec::new();
        while off < end {
            let region = self
                .region_by_file(off)
                .ok_or(UffdError::Layout("a data page is outside every region"))?;
            let r = self.regions[region];
            let take = (r.file_end() - off).min(end - off);
            out.push(Seg {
                region,
                host: r.base + (off - r.offset),
                file_offset: off,
                len: take,
            });
            off += take;
        }
        Ok(out)
    }

    /// The extent holding file page `p`.
    fn extent_of(&self, p: u64) -> Option<Extent> {
        let i = self
            .extents
            .partition_point(|e| e.start_page <= p)
            .checked_sub(1)?;
        let e = self.extents[i];
        (p < e.start_page + e.page_count).then_some(e)
    }

    /// First file page after `p` that starts a data extent.
    fn next_data_start(&self, p: u64) -> Option<u64> {
        let i = self.extents.partition_point(|e| e.start_page <= p);
        self.extents.get(i).map(|e| e.start_page)
    }
}

// ---------------------------------------------------------------------------- the kernel seam

/// The four things the page server needs from a userfaultfd. [`KernelUffd`] is the real one; tests
/// use a fake that records the calls.
pub trait Uffd {
    /// `UFFDIO_COPY`: install `src` (whole pages) at host address `dst`. Pages that already exist
    /// are skipped, not an error.
    ///
    /// # Errors
    /// [`UffdError::Os`].
    fn copy(&mut self, dst: u64, src: &[u8]) -> Result<(), UffdError>;

    /// `UFFDIO_ZEROPAGE`: install `len` bytes of zero pages at `dst`. Existing pages are skipped.
    ///
    /// # Errors
    /// [`UffdError::Os`].
    fn zeropage(&mut self, dst: u64, len: u64) -> Result<(), UffdError>;

    /// `UFFDIO_WAKE`: wake whoever faulted on `[dst, dst + len)`, for a page that is already
    /// installed.
    ///
    /// # Errors
    /// [`UffdError::Os`].
    fn wake(&mut self, dst: u64, len: u64) -> Result<(), UffdError>;

    /// Drains the page faults queued since the last call without blocking: the page-aligned host
    /// address of each. An empty list means none.
    ///
    /// # Errors
    /// [`UffdError::Os`].
    fn pending_faults(&mut self) -> Result<Vec<u64>, UffdError>;
}

// ---------------------------------------------------------------------------- the planner

/// When zero pages are installed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZeroFill {
    /// Only a zero run around a page the guest faulted on.
    OnFault,
    /// On fault, and every remaining zero page once all data is in.
    Eager,
}

/// What a page server did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Report {
    /// Data pages installed with `COPY`.
    pub copied_pages: u64,
    /// Zero pages installed with `ZEROPAGE`.
    pub zeroed_pages: u64,
    /// `COPY` calls.
    pub copy_calls: u64,
    /// `ZEROPAGE` calls.
    pub zero_calls: u64,
    /// Faults seen.
    pub faults: u64,
    /// Faults for a page that was already installed (answered with a wake).
    pub duplicate_faults: u64,
}

/// One bit per page of the layout: installed or not.
struct Installed(Vec<u64>);

impl Installed {
    fn new(pages: u64) -> Self {
        Self(vec![0; word(pages) + 1])
    }

    fn get(&self, page: u64) -> bool {
        self.0[word(page)] >> (page % 64) & 1 == 1
    }

    fn set(&mut self, page: u64) {
        self.0[word(page)] |= 1 << (page % 64);
    }
}

/// Index of the bit word of `page`; `page` is below [`PAGES_MAX`], so this never truncates.
#[allow(clippy::cast_possible_truncation)]
fn word(page: u64) -> usize {
    (page / 64) as usize
}

/// A planned `COPY`: `len` bytes from `data_start` of the chunk to `host`.
struct CopyOp {
    host: u64,
    first_page: u64,
    data_start: usize,
    len: u64,
}

/// Drives a [`Uffd`] from a pack: serves faults first, installs each page exactly once.
pub struct PageServer<U> {
    layout: Layout,
    uffd: U,
    zero: ZeroFill,
    installed: Installed,
    /// Page-aligned host addresses of data pages the guest waits on.
    pending: BTreeSet<u64>,
    report: Report,
}

impl<U: Uffd> PageServer<U> {
    /// A server with nothing installed yet.
    #[must_use]
    pub fn new(layout: Layout, uffd: U, zero: ZeroFill) -> Self {
        let installed = Installed::new(layout.total_pages());
        Self {
            layout,
            uffd,
            zero,
            installed,
            pending: BTreeSet::new(),
            report: Report::default(),
        }
    }

    /// What was done so far.
    #[must_use]
    pub fn report(&self) -> Report {
        self.report
    }

    /// Data pages the guest waits on whose chunk has not arrived.
    #[must_use]
    pub fn pending(&self) -> usize {
        self.pending.len()
    }

    /// The userfaultfd behind the server.
    #[must_use]
    pub fn uffd(&self) -> &U {
        &self.uffd
    }

    /// Streams the whole pack in: serves the faults seen so far, then each chunk as it arrives,
    /// and with [`ZeroFill::Eager`] the remaining zero pages at the end.
    ///
    /// The caller keeps calling [`Self::absorb_faults`] afterwards while the VM runs.
    ///
    /// # Errors
    /// [`UffdError::Pack`] (verification failure or truncation, before any page of the failing
    /// frame is installed), [`UffdError::Accounting`], [`UffdError::Os`].
    pub async fn run<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut PackReader<R>,
    ) -> Result<(), UffdError> {
        loop {
            self.absorb_faults()?;
            match reader.next_chunk().await? {
                Some(chunk) => self.apply_chunk(&chunk)?,
                None => break,
            }
        }
        self.absorb_faults()?;
        if self.report.copied_pages != self.layout.data_pages() {
            return Err(UffdError::Accounting(
                "the pack ended before every data page arrived",
            ));
        }
        if self.zero == ZeroFill::Eager {
            self.fill_zero()?;
        }
        Ok(())
    }

    /// Drains the queued faults. A fault on a zero page installs a zero run at once; a fault on a
    /// data page waits for its chunk (and is served first when it arrives); a fault on a page
    /// that is already installed gets a wake.
    ///
    /// # Errors
    /// [`UffdError::Layout`] for a fault outside every region, [`UffdError::Os`].
    pub fn absorb_faults(&mut self) -> Result<(), UffdError> {
        for fault in self.uffd.pending_faults()? {
            let addr = fault & !(PAGE - 1);
            let (region, page) = self
                .layout
                .locate_host(addr)
                .ok_or(UffdError::Layout("a fault outside every region"))?;
            self.report.faults += 1;
            if self.installed.get(page) {
                self.report.duplicate_faults += 1;
                self.uffd.wake(addr, PAGE)?;
                continue;
            }
            let r = self.layout.regions[region];
            if self
                .layout
                .extent_of((r.offset + (addr - r.base)) / PAGE)
                .is_some()
            {
                self.pending.insert(addr);
            } else {
                self.zero_run(region, addr)?;
            }
        }
        Ok(())
    }

    /// Installs one verified chunk. The pieces holding a pending fault go first.
    ///
    /// # Errors
    /// [`UffdError::Accounting`] when the chunk is not page aligned, leaves its extent or holds
    /// a page that is already installed (nothing is installed then); [`UffdError::Layout`];
    /// [`UffdError::Os`].
    pub fn apply_chunk(&mut self, chunk: &Chunk) -> Result<(), UffdError> {
        let len = chunk.data.len() as u64;
        if !chunk.file_offset.is_multiple_of(PAGE) || len == 0 || !len.is_multiple_of(PAGE) {
            return Err(UffdError::Accounting(
                "a chunk is not a whole number of pages",
            ));
        }
        let first = chunk.file_offset / PAGE;
        let extent = self.layout.extent_of(first).ok_or(UffdError::Accounting(
            "a chunk starts outside the data extents",
        ))?;
        if first + len / PAGE > extent.start_page + extent.page_count {
            return Err(UffdError::Accounting("a chunk leaves its extent"));
        }
        let mut ops = Vec::new();
        for seg in self.layout.segments(chunk.file_offset, len)? {
            let mut done = 0;
            while done < seg.len {
                let take = (seg.len - done).min(COPY_MAX_PAGES * PAGE);
                let host = seg.host + done;
                ops.push(CopyOp {
                    host,
                    first_page: self.layout.locate_host(host).map_or(0, |(_, p)| p),
                    data_start: usize::try_from(seg.file_offset - chunk.file_offset + done)
                        .map_err(|_| UffdError::Layout("chunk exceeds the address space"))?,
                    len: take,
                });
                done += take;
            }
        }
        if ops
            .iter()
            .any(|op| (0..op.len / PAGE).any(|i| self.installed.get(op.first_page + i)))
        {
            return Err(UffdError::Accounting(
                "a chunk holds a page that is already installed",
            ));
        }
        // Pending faults first; the sort is stable, so the file order holds otherwise.
        ops.sort_by_key(|op| !self.holds_pending(op.host, op.len));
        for op in ops {
            let end = op.data_start + usize::try_from(op.len).unwrap_or(usize::MAX);
            self.uffd.copy(op.host, &chunk.data[op.data_start..end])?;
            for i in 0..op.len / PAGE {
                self.installed.set(op.first_page + i);
            }
            let served: Vec<u64> = self
                .pending
                .range(op.host..op.host + op.len)
                .copied()
                .collect();
            for addr in served {
                self.pending.remove(&addr);
            }
            self.report.copied_pages += op.len / PAGE;
            self.report.copy_calls += 1;
        }
        Ok(())
    }

    fn holds_pending(&self, host: u64, len: u64) -> bool {
        self.pending.range(host..host + len).next().is_some()
    }

    /// Installs the zero run that starts at the not-yet-installed zero page `addr` of `region`:
    /// at most [`ZERO_RUN_MAX_PAGES`], ending before the next data page, the region end or the
    /// first page already installed. Returns its length in pages.
    fn zero_run(&mut self, region: usize, addr: u64) -> Result<u64, UffdError> {
        let r = self.layout.regions[region];
        let file_page = (r.offset + (addr - r.base)) / PAGE;
        let first = self.layout.first_page[region] + (addr - r.base) / PAGE;
        let mut limit = ZERO_RUN_MAX_PAGES.min((r.end() - addr) / PAGE);
        if let Some(next) = self.layout.next_data_start(file_page) {
            limit = limit.min(next - file_page);
        }
        let mut pages = 1;
        while pages < limit && !self.installed.get(first + pages) {
            pages += 1;
        }
        self.uffd.zeropage(addr, pages * PAGE)?;
        for i in 0..pages {
            self.installed.set(first + i);
        }
        self.report.zeroed_pages += pages;
        self.report.zero_calls += 1;
        Ok(pages)
    }

    /// Installs every zero page that is still missing, region by region.
    fn fill_zero(&mut self) -> Result<(), UffdError> {
        for region in 0..self.layout.regions.len() {
            let r = self.layout.regions[region];
            let mut addr = r.base;
            while addr < r.end() {
                let page = self.layout.first_page[region] + (addr - r.base) / PAGE;
                let is_data = self
                    .layout
                    .extent_of((r.offset + (addr - r.base)) / PAGE)
                    .is_some();
                addr += if self.installed.get(page) || is_data {
                    PAGE
                } else {
                    self.zero_run(region, addr)? * PAGE
                };
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------- real ioctls

const UFFD_API: u64 = 0xAA;
const UFFDIO_API: libc::Ioctl = 0xC018_AA3F;
const UFFDIO_REGISTER: libc::Ioctl = 0xC020_AA00;
const UFFDIO_WAKE: libc::Ioctl = 0x8010_AA02;
const UFFDIO_COPY: libc::Ioctl = 0xC028_AA03;
const UFFDIO_ZEROPAGE: libc::Ioctl = 0xC020_AA04;
const UFFD_EVENT_PAGEFAULT: u8 = 0x12;
/// `sizeof(struct uffd_msg)`.
const UFFD_MSG_LEN: usize = 32;
/// Retries of a call the kernel answers `EAGAIN` (the address space is changing).
const EAGAIN_RETRIES: u32 = 100;

#[repr(C)]
struct UffdioApi {
    api: u64,
    features: u64,
    ioctls: u64,
}

#[repr(C)]
struct UffdioRange {
    start: u64,
    len: u64,
}

#[repr(C)]
struct UffdioRegister {
    range: UffdioRange,
    mode: u64,
    ioctls: u64,
}

#[repr(C)]
struct UffdioCopy {
    dst: u64,
    src: u64,
    len: u64,
    mode: u64,
    copy: i64,
}

#[repr(C)]
struct UffdioZeropage {
    range: UffdioRange,
    mode: u64,
    zeropage: i64,
}

fn errno() -> i32 {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
}

/// The real userfaultfd. Firecracker opens it non-blocking and has already done the API
/// handshake and the registration; [`Self::open_registered`] does both for a test.
#[derive(Debug)]
pub struct KernelUffd {
    fd: OwnedFd,
    /// Pages the kernel reported as already installed (skipped, see [`Uffd::copy`]).
    pub existing_pages: u64,
    /// Events other than a page fault (for example `UFFD_EVENT_REMOVE` from a balloon).
    pub ignored_events: u64,
}

impl KernelUffd {
    /// Wraps the fd received in the handshake.
    #[must_use]
    pub fn from_fd(fd: OwnedFd) -> Self {
        Self {
            fd,
            existing_pages: 0,
            ignored_events: 0,
        }
    }

    /// Creates a user-mode-only, non-blocking userfaultfd, does the API handshake and registers
    /// `[start, start + len)` for missing-page faults. For tests and tools; Firecracker does the
    /// same for the guest memory before it sends the fd.
    ///
    /// # Errors
    /// [`UffdError::Os`], for example `EPERM` when the sandbox forbids `userfaultfd`.
    pub fn open_registered(start: u64, len: u64) -> Result<Self, UffdError> {
        const USER_MODE_ONLY: libc::c_int = 1;
        // SAFETY: a plain syscall with integer arguments.
        let raw = unsafe {
            libc::syscall(
                libc::SYS_userfaultfd,
                libc::O_CLOEXEC | libc::O_NONBLOCK | USER_MODE_ONLY,
            )
        };
        let raw = RawFd::try_from(raw).ok().filter(|fd| *fd >= 0);
        let raw = raw.ok_or(UffdError::Os {
            op: "userfaultfd",
            errno: errno(),
        })?;
        // SAFETY: `raw` is a descriptor the kernel just created for us.
        let this = Self::from_fd(unsafe { OwnedFd::from_raw_fd(raw) });
        let mut api = UffdioApi {
            api: UFFD_API,
            features: 0,
            ioctls: 0,
        };
        this.ioctl(UFFDIO_API, &raw mut api, "UFFDIO_API")?;
        let mut reg = UffdioRegister {
            range: UffdioRange { start, len },
            mode: 1,
            ioctls: 0,
        };
        this.ioctl(UFFDIO_REGISTER, &raw mut reg, "UFFDIO_REGISTER")?;
        Ok(this)
    }

    fn ioctl<T>(
        &self,
        request: libc::Ioctl,
        arg: *mut T,
        op: &'static str,
    ) -> Result<(), UffdError> {
        // SAFETY: `arg` points at a live `repr(C)` struct of the layout `request` expects.
        let r = unsafe { libc::ioctl(self.fd.as_raw_fd(), request, arg) };
        if r == 0 {
            Ok(())
        } else {
            Err(UffdError::Os { op, errno: errno() })
        }
    }
}

impl Uffd for KernelUffd {
    fn copy(&mut self, dst: u64, src: &[u8]) -> Result<(), UffdError> {
        let len = src.len() as u64;
        let (mut done, mut retries) = (0u64, 0);
        while done < len {
            let mut c = UffdioCopy {
                dst: dst + done,
                src: src.as_ptr() as u64 + done,
                len: len - done,
                mode: 0,
                copy: 0,
            };
            match self.ioctl(UFFDIO_COPY, &raw mut c, "UFFDIO_COPY") {
                Ok(()) => return Ok(()),
                // A partial copy: the kernel says how far it got.
                Err(_) if c.copy > 0 => done += c.copy.unsigned_abs(),
                Err(UffdError::Os {
                    errno: libc::EEXIST,
                    ..
                }) => {
                    // Someone installed the page first; make sure its faulter runs.
                    self.existing_pages += 1;
                    self.wake(dst + done, PAGE)?;
                    done += PAGE;
                }
                Err(UffdError::Os {
                    errno: libc::EAGAIN,
                    ..
                }) if retries < EAGAIN_RETRIES => {
                    retries += 1;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    fn zeropage(&mut self, dst: u64, len: u64) -> Result<(), UffdError> {
        let (mut done, mut retries) = (0u64, 0);
        while done < len {
            let mut z = UffdioZeropage {
                range: UffdioRange {
                    start: dst + done,
                    len: len - done,
                },
                mode: 0,
                zeropage: 0,
            };
            match self.ioctl(UFFDIO_ZEROPAGE, &raw mut z, "UFFDIO_ZEROPAGE") {
                Ok(()) => return Ok(()),
                Err(_) if z.zeropage > 0 => done += z.zeropage.unsigned_abs(),
                Err(UffdError::Os {
                    errno: libc::EEXIST,
                    ..
                }) => {
                    // Someone installed the page first; make sure its faulter runs.
                    self.existing_pages += 1;
                    self.wake(dst + done, PAGE)?;
                    done += PAGE;
                }
                Err(UffdError::Os {
                    errno: libc::EAGAIN,
                    ..
                }) if retries < EAGAIN_RETRIES => {
                    retries += 1;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    fn wake(&mut self, dst: u64, len: u64) -> Result<(), UffdError> {
        let mut range = UffdioRange { start: dst, len };
        self.ioctl(UFFDIO_WAKE, &raw mut range, "UFFDIO_WAKE")
    }

    fn pending_faults(&mut self) -> Result<Vec<u64>, UffdError> {
        let mut faults = Vec::new();
        let mut buf = [0u8; UFFD_MSG_LEN * 64];
        loop {
            // SAFETY: `buf` is a live buffer of the length passed.
            let n = unsafe { libc::read(self.fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
            if n < 0 {
                return match errno() {
                    libc::EAGAIN => Ok(faults),
                    libc::EINTR => continue,
                    errno => Err(UffdError::Os {
                        op: "read userfaultfd",
                        errno,
                    }),
                };
            }
            let n = n.unsigned_abs();
            if n == 0 {
                return Ok(faults);
            }
            for msg in buf[..n].as_chunks::<UFFD_MSG_LEN>().0 {
                if msg[0] == UFFD_EVENT_PAGEFAULT {
                    let addr = u64::from_ne_bytes(msg[16..24].try_into().unwrap_or([0; 8]));
                    faults.push(addr & !(PAGE - 1));
                } else {
                    self.ignored_events += 1;
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "uffd_tests.rs"]
mod tests;

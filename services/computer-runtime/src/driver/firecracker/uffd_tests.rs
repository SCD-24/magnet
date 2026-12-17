//! Tests of the UFFD page server: handshake parsing, the planner over a simulated 96 MiB
//! two-region guest, error paths, and (when the sandbox allows it) the real ioctls.
#![allow(clippy::cast_possible_truncation, clippy::many_single_char_names)]

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::os::fd::IntoRawFd;

use super::*;
use crate::snapshot_pack::{write_pack, PackMeta, PackSummary, SnapshotOwner, FRAME_MAX};

const MIB: u64 = 1 << 20;
const BASE_A: u64 = 0x7f00_0000_0000;
const BASE_B: u64 = 0x7f00_1000_0000;

fn two_regions() -> Vec<Region> {
    vec![
        Region {
            base: BASE_A,
            size: 64 * MIB,
            offset: 0,
        },
        Region {
            base: BASE_B,
            size: 32 * MIB,
            offset: 64 * MIB,
        },
    ]
}

fn region_json(r: &Region) -> String {
    format!(
        r#"{{"base_host_virt_addr":{},"size":{},"offset":{},"page_size":4096}}"#,
        r.base, r.size, r.offset
    )
}

fn layout_json(regions: &[Region]) -> String {
    format!(
        "[{}]",
        regions
            .iter()
            .map(region_json)
            .collect::<Vec<_>>()
            .join(",")
    )
}

// ------------------------------------------------------------------ handshake: layout JSON

#[test]
fn parses_the_layout_firecracker_sends() {
    let json = layout_json(&two_regions());
    assert_eq!(parse_regions(json.as_bytes()).unwrap(), two_regions());
}

#[test]
fn accepts_the_older_page_size_kib_field() {
    let json = format!(
        r#"[{{"base_host_virt_addr":{BASE_A},"size":4096,"offset":0,"page_size_kib":4096}}]"#
    );
    assert_eq!(parse_regions(json.as_bytes()).unwrap().len(), 1);
}

fn layout_err(json: &str) -> UffdError {
    parse_regions(json.as_bytes()).unwrap_err()
}

#[test]
fn refuses_a_layout_that_is_not_a_list_of_regions() {
    assert!(matches!(layout_err("{}"), UffdError::Handshake(_)));
    assert!(matches!(layout_err("[1]"), UffdError::Handshake(_)));
    assert!(matches!(layout_err("not json"), UffdError::Handshake(_)));
    assert!(matches!(layout_err(""), UffdError::Handshake(_)));
    assert!(matches!(layout_err("[]"), UffdError::Layout(_)));
}

#[test]
fn refuses_a_region_with_a_missing_or_wrong_typed_field() {
    let missing = r#"[{"base_host_virt_addr":4096,"size":4096}]"#;
    assert!(matches!(
        layout_err(missing),
        UffdError::HandshakeField("offset")
    ));
    let negative = r#"[{"base_host_virt_addr":4096,"size":-4096,"offset":0}]"#;
    assert!(matches!(
        layout_err(negative),
        UffdError::HandshakeField("size")
    ));
    let text = r#"[{"base_host_virt_addr":"4096","size":4096,"offset":0}]"#;
    assert!(matches!(
        layout_err(text),
        UffdError::HandshakeField("base_host_virt_addr")
    ));
}

#[test]
fn refuses_hugepage_backed_regions() {
    let json = r#"[{"base_host_virt_addr":4096,"size":2097152,"offset":0,"page_size":2097152}]"#;
    assert!(matches!(layout_err(json), UffdError::Handshake(_)));
}

#[test]
fn refuses_regions_that_are_not_usable() {
    let bad = |r: Region| check_regions(&[r]).unwrap_err();
    assert!(matches!(
        bad(Region {
            base: BASE_A,
            size: 0,
            offset: 0
        }),
        UffdError::Layout(_)
    ));
    assert!(matches!(
        bad(Region {
            base: BASE_A,
            size: 100,
            offset: 0
        }),
        UffdError::Layout(_)
    ));
    assert!(matches!(
        bad(Region {
            base: BASE_A + 1,
            size: 4096,
            offset: 0
        }),
        UffdError::Layout(_)
    ));
    assert!(matches!(
        bad(Region {
            base: BASE_A,
            size: 4096,
            offset: 8
        }),
        UffdError::Layout(_)
    ));
    assert!(matches!(
        bad(Region {
            base: u64::MAX - 4095,
            size: 8192,
            offset: 0
        }),
        UffdError::Layout(_)
    ));
    assert!(matches!(
        bad(Region {
            base: BASE_A,
            size: 4096,
            offset: u64::MAX - 4095
        }),
        UffdError::Layout(_)
    ));
    assert!(matches!(
        bad(Region {
            base: BASE_A,
            size: 1 << 50,
            offset: 0
        }),
        UffdError::Layout(_)
    ));
    assert!(check_regions(&[]).is_err());
}

#[test]
fn refuses_overlapping_regions() {
    let a = Region {
        base: BASE_A,
        size: 8192,
        offset: 0,
    };
    let host_overlap = Region {
        base: BASE_A + 4096,
        size: 8192,
        offset: 8192,
    };
    let file_overlap = Region {
        base: BASE_A + 8192,
        size: 8192,
        offset: 4096,
    };
    assert!(matches!(
        check_regions(&[a, host_overlap]),
        Err(UffdError::Layout(_))
    ));
    assert!(matches!(
        check_regions(&[a, file_overlap]),
        Err(UffdError::Layout(_))
    ));
    let touching = Region {
        base: BASE_A + 8192,
        size: 4096,
        offset: 8192,
    };
    assert!(check_regions(&[a, touching]).is_ok());
}

#[test]
fn refuses_too_many_regions() {
    let many: Vec<Region> = (0..=REGIONS_MAX as u64)
        .map(|i| Region {
            base: BASE_A + i * 8192,
            size: 4096,
            offset: i * 4096,
        })
        .collect();
    assert!(check_regions(&many).is_err());
}

// ------------------------------------------------------------------ handshake: socket and fd

/// Sends `data` with `fds` as one `SCM_RIGHTS` message.
fn send_with_fds(sock: &UnixStream, data: &[u8], fds: &[RawFd]) {
    let mut iov = libc::iovec {
        iov_base: data.as_ptr().cast_mut().cast(),
        iov_len: data.len(),
    };
    let mut control = [0u64; 16];
    // SAFETY: zeroed `msghdr` is valid; pointers below outlive the `sendmsg` call.
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &raw mut iov;
    msg.msg_iovlen = 1;
    if !fds.is_empty() {
        let payload = std::mem::size_of_val(fds) as u32;
        msg.msg_control = control.as_mut_ptr().cast();
        // SAFETY: `control` is large enough for the header and the fds.
        unsafe {
            msg.msg_controllen = libc::CMSG_SPACE(payload) as _;
            let cm = libc::CMSG_FIRSTHDR(&raw const msg);
            (*cm).cmsg_level = libc::SOL_SOCKET;
            (*cm).cmsg_type = libc::SCM_RIGHTS;
            (*cm).cmsg_len = libc::CMSG_LEN(payload) as _;
            std::ptr::copy_nonoverlapping(
                fds.as_ptr().cast::<u8>(),
                libc::CMSG_DATA(cm),
                payload as usize,
            );
        }
    }
    // SAFETY: as above.
    let n = unsafe { libc::sendmsg(sock.as_raw_fd(), &raw const msg, 0) };
    assert_eq!(
        n.cast_unsigned(),
        data.len(),
        "sendmsg: {}",
        std::io::Error::last_os_error()
    );
}

/// A harmless fd to stand in for the userfaultfd: the read end of a pipe.
fn fake_fd() -> OwnedFd {
    let mut ends = [0; 2];
    // SAFETY: `ends` has room for two fds.
    assert_eq!(unsafe { libc::pipe(ends.as_mut_ptr()) }, 0);
    // SAFETY: the kernel just created both descriptors.
    unsafe { libc::close(ends[1]) };
    // SAFETY: `ends[0]` is a fresh, owned descriptor.
    unsafe { OwnedFd::from_raw_fd(ends[0]) }
}

fn fd_is_open(fd: RawFd) -> bool {
    // SAFETY: `fcntl(F_GETFD)` only reads descriptor flags.
    unsafe { libc::fcntl(fd, libc::F_GETFD) != -1 }
}

#[test]
fn receives_the_layout_and_the_fd_over_a_socketpair() {
    let (tx, rx) = UnixStream::pair().unwrap();
    let fd = fake_fd();
    let sent = fd.as_raw_fd();
    send_with_fds(&tx, layout_json(&two_regions()).as_bytes(), &[sent]);
    let hs = recv_handshake(&rx).unwrap();
    assert_eq!(hs.regions, two_regions());
    assert_ne!(
        hs.uffd.as_raw_fd(),
        sent,
        "the receiver gets its own descriptor"
    );
    // SAFETY: `F_GETFD` on an owned fd.
    let flags = unsafe { libc::fcntl(hs.uffd.as_raw_fd(), libc::F_GETFD) };
    assert!(
        flags & libc::FD_CLOEXEC != 0,
        "the received fd is close-on-exec"
    );
}

#[test]
fn reads_a_layout_the_peer_sent_in_pieces() {
    let (tx, rx) = UnixStream::pair().unwrap();
    let json = layout_json(&two_regions());
    let (head, tail) = json.as_bytes().split_at(40);
    send_with_fds(&tx, head, &[fake_fd().as_raw_fd()]);
    let tail = tail.to_vec();
    let writer = std::thread::spawn(move || {
        use std::io::Write;
        (&tx).write_all(&tail).unwrap();
    });
    let hs = recv_handshake(&rx).unwrap();
    writer.join().unwrap();
    assert_eq!(hs.regions, two_regions());
}

fn handshake_err(data: &[u8], fds: &[RawFd]) -> UffdError {
    let (tx, rx) = UnixStream::pair().unwrap();
    send_with_fds(&tx, data, fds);
    drop(tx);
    recv_handshake(&rx).unwrap_err()
}

#[test]
fn refuses_a_handshake_without_an_fd() {
    let json = layout_json(&two_regions());
    assert!(matches!(
        handshake_err(json.as_bytes(), &[]),
        UffdError::Handshake("no userfaultfd was passed")
    ));
}

#[test]
fn refuses_and_closes_extra_fds() {
    let (a, b) = (fake_fd(), fake_fd());
    let json = layout_json(&two_regions());
    let e = handshake_err(json.as_bytes(), &[a.as_raw_fd(), b.as_raw_fd()]);
    assert!(matches!(
        e,
        UffdError::Handshake("more than one fd was passed")
    ));
}

#[test]
fn refuses_a_truncated_or_garbage_layout_and_closes_the_fd() {
    let fd = fake_fd();
    let json = layout_json(&two_regions());
    let cut = &json.as_bytes()[..json.len() - 5];
    assert!(matches!(
        handshake_err(cut, &[fd.as_raw_fd()]),
        UffdError::Handshake("the layout is truncated")
    ));
    assert!(matches!(
        handshake_err(b"\xff\xfe", &[fd.as_raw_fd()]),
        UffdError::Handshake(_)
    ));
    assert!(matches!(
        handshake_err(b"[]", &[fd.as_raw_fd()]),
        UffdError::Layout(_)
    ));
}

#[test]
fn does_not_leak_the_received_fd_on_an_invalid_layout() {
    let (tx, rx) = UnixStream::pair().unwrap();
    // The fd numbers of this process are visible: the receiver's new fd is the lowest free one.
    let probe = fake_fd();
    let expected = probe.into_raw_fd();
    // SAFETY: closing the probe frees its number again.
    unsafe { libc::close(expected) };
    send_with_fds(&tx, b"{}", &[fake_fd().as_raw_fd()]);
    assert!(recv_handshake(&rx).is_err());
    assert!(
        !fd_is_open(expected),
        "the fd received with a bad layout was closed"
    );
}

#[test]
fn refuses_a_peer_that_closes_before_sending() {
    let (tx, rx) = UnixStream::pair().unwrap();
    drop(tx);
    assert!(matches!(recv_handshake(&rx), Err(UffdError::Handshake(_))));
}

#[test]
fn refuses_an_oversized_layout() {
    let (tx, rx) = UnixStream::pair().unwrap();
    rx.set_read_timeout(Some(std::time::Duration::from_secs(5)))
        .unwrap();
    let big = vec![b' '; HANDSHAKE_MAX + 100];
    let mut open = b"[".to_vec();
    open.extend_from_slice(&big);
    let fd = fake_fd();
    let writer = std::thread::spawn(move || {
        use std::io::Write;
        send_with_fds(&tx, &open[..4096], &[fd.as_raw_fd()]);
        let _ = (&tx).write_all(&open[4096..]);
    });
    let e = recv_handshake(&rx).unwrap_err();
    writer.join().unwrap();
    assert!(
        matches!(e, UffdError::Handshake("the layout is too large")),
        "{e}"
    );
}

// ------------------------------------------------------------------ the simulated guest

/// File pages of the 96 MiB guest that hold data, with a fill byte each. Region A is file pages
/// 0..16384, region B 16384..24576, so the run 16383..16387 crosses the boundary and the run
/// 20000..20600 needs several COPY calls.
fn data_pages() -> BTreeMap<u64, u8> {
    let mut pages = BTreeMap::new();
    let runs = [0..4, 100..110, 16383..16387, 20000..20600, 24575..24576];
    for run in runs {
        for p in run {
            pages.insert(p, (p % 250 + 1) as u8);
        }
    }
    pages
}

fn owner() -> SnapshotOwner {
    SnapshotOwner {
        user_id: "u".into(),
        vm_id: "vm".into(),
        snapshot_id: "s".into(),
    }
}

fn page_bytes(fill: u8) -> Vec<u8> {
    vec![fill; PAGE as usize]
}

/// Packs the sparse 96 MiB memory file described by `pages`.
async fn pack_of(pages: &BTreeMap<u64, u8>) -> (Vec<u8>, PackSummary) {
    use std::io::{Seek, SeekFrom, Write};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mem");
    let mut f = std::fs::File::create(&path).unwrap();
    f.set_len(96 * MIB).unwrap();
    for (p, fill) in pages {
        f.seek(SeekFrom::Start(p * PAGE)).unwrap();
        f.write_all(&page_bytes(*fill)).unwrap();
    }
    drop(f);
    let meta = PackMeta {
        owner: owner(),
        backend: "firecracker",
        compat: "t".into(),
        created_at: 1,
    };
    let mut out = Vec::new();
    let summary = write_pack(&path, &[], &meta, &dir.path().join("spool"), &mut out)
        .await
        .unwrap();
    (out, summary)
}

async fn reader<'a>(bytes: &'a [u8], summary: &'a PackSummary) -> PackReader<&'a [u8]> {
    PackReader::open(bytes, summary.manifest_sha256, &owner())
        .await
        .unwrap()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Call {
    Copy { dst: u64, len: u64 },
    Zero { dst: u64, len: u64 },
    Wake { dst: u64, len: u64 },
}

#[derive(Debug, PartialEq, Eq)]
enum Page {
    Zero,
    Data(Vec<u8>),
}

/// A userfaultfd that records every call and refuses to install a page twice.
#[derive(Default)]
struct Fake {
    calls: Vec<Call>,
    pages: HashMap<u64, Page>,
    batches: VecDeque<Vec<u64>>,
    fail_copy_after: Option<usize>,
}

impl Fake {
    fn install(&mut self, addr: u64, page: Page) -> Result<(), UffdError> {
        if self.pages.insert(addr, page).is_some() {
            return Err(UffdError::Os {
                op: "fake: page installed twice",
                errno: libc::EEXIST,
            });
        }
        Ok(())
    }
}

impl Uffd for Fake {
    fn copy(&mut self, dst: u64, src: &[u8]) -> Result<(), UffdError> {
        if self.fail_copy_after == Some(self.calls.len()) {
            return Err(UffdError::Os {
                op: "fake: copy",
                errno: libc::EFAULT,
            });
        }
        self.calls.push(Call::Copy {
            dst,
            len: src.len() as u64,
        });
        for (i, page) in src.chunks(PAGE as usize).enumerate() {
            self.install(dst + i as u64 * PAGE, Page::Data(page.to_vec()))?;
        }
        Ok(())
    }

    fn zeropage(&mut self, dst: u64, len: u64) -> Result<(), UffdError> {
        self.calls.push(Call::Zero { dst, len });
        for i in 0..len / PAGE {
            self.install(dst + i * PAGE, Page::Zero)?;
        }
        Ok(())
    }

    fn wake(&mut self, dst: u64, len: u64) -> Result<(), UffdError> {
        self.calls.push(Call::Wake { dst, len });
        Ok(())
    }

    fn pending_faults(&mut self) -> Result<Vec<u64>, UffdError> {
        Ok(self.batches.pop_front().unwrap_or_default())
    }
}

fn host_of(file_page: u64) -> u64 {
    if file_page < 16384 {
        BASE_A + file_page * PAGE
    } else {
        BASE_B + (file_page - 16384) * PAGE
    }
}

fn server(pack: &PackSummary, zero: ZeroFill, fake: Fake, extents: &[Extent]) -> PageServer<Fake> {
    let _ = pack;
    PageServer::new(Layout::new(two_regions(), extents).unwrap(), fake, zero)
}

async fn extents_of(bytes: &[u8], summary: &PackSummary) -> Vec<Extent> {
    reader(bytes, summary).await.manifest().extents.clone()
}

/// Every page of the layout is installed once, with the right content.
fn assert_every_page_once(fake: &Fake, pages: &BTreeMap<u64, u8>) {
    assert_eq!(
        fake.pages.len() as u64,
        96 * MIB / PAGE,
        "every page installed"
    );
    for p in 0..96 * MIB / PAGE {
        let got = fake
            .pages
            .get(&host_of(p))
            .unwrap_or_else(|| panic!("page {p} missing"));
        match pages.get(&p) {
            Some(fill) => assert_eq!(got, &Page::Data(page_bytes(*fill)), "page {p}"),
            None => assert_eq!(got, &Page::Zero, "page {p}"),
        }
    }
}

#[tokio::test]
async fn eager_run_installs_every_page_of_both_regions_exactly_once() {
    let pages = data_pages();
    let (bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let mut s = server(&summary, ZeroFill::Eager, Fake::default(), &extents);
    s.run(&mut reader(&bytes, &summary).await).await.unwrap();
    assert_every_page_once(s.uffd(), &pages);
    let r = s.report();
    assert_eq!(r.copied_pages, pages.len() as u64);
    assert_eq!(r.copied_pages + r.zeroed_pages, 96 * MIB / PAGE);
    assert_eq!(r.faults, 0);
    assert_eq!(s.pending(), 0);
}

#[tokio::test]
async fn copies_never_cross_a_region_or_exceed_the_copy_cap() {
    let pages = data_pages();
    let (bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let mut s = server(&summary, ZeroFill::Eager, Fake::default(), &extents);
    s.run(&mut reader(&bytes, &summary).await).await.unwrap();
    for call in &s.uffd().calls {
        let (dst, len) = match *call {
            Call::Copy { dst, len } => {
                assert!(len <= COPY_MAX_PAGES * PAGE);
                (dst, len)
            }
            Call::Zero { dst, len } => {
                assert!(len <= ZERO_RUN_MAX_PAGES * PAGE);
                (dst, len)
            }
            Call::Wake { .. } => panic!("no wake without a duplicate fault"),
        };
        let in_a = dst >= BASE_A && dst + len <= BASE_A + 64 * MIB;
        let in_b = dst >= BASE_B && dst + len <= BASE_B + 32 * MIB;
        assert!(in_a || in_b, "{call:?} crosses a region");
    }
    // The run across the region boundary became (at least) two copies, one per region.
    let copies = s
        .uffd()
        .calls
        .iter()
        .filter(|c| matches!(c, Call::Copy { .. }))
        .count();
    assert!(copies >= 5);
}

#[tokio::test]
async fn on_fault_mode_installs_zero_pages_only_around_faults() {
    let pages = data_pages();
    let (bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let mut fake = Fake::default();
    // Page 5 (zero, next data page is 100) and an unaligned address inside page 30.
    fake.batches.push_back(vec![host_of(5), host_of(30) + 123]);
    let mut s = server(&summary, ZeroFill::OnFault, fake, &extents);
    s.run(&mut reader(&bytes, &summary).await).await.unwrap();
    let r = s.report();
    // Zero run 1: pages 5..69 (64 pages); the fault in page 30 is inside it and gets no call.
    assert_eq!(r.faults, 2);
    assert_eq!(r.duplicate_faults, 1);
    assert_eq!(r.zero_calls, 1);
    assert_eq!(r.zeroed_pages, 64);
    assert_eq!(r.copied_pages, pages.len() as u64);
    assert_eq!(
        s.uffd().pages.len() as u64,
        r.copied_pages + 64,
        "nothing else was installed"
    );
    assert!(s.uffd().calls.contains(&Call::Wake {
        dst: host_of(30),
        len: PAGE
    }));
}

#[tokio::test]
async fn a_zero_run_stops_before_the_next_data_page() {
    let pages = data_pages();
    let (bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let mut fake = Fake::default();
    fake.batches.push_back(vec![host_of(96)]); // pages 96..100 are zero, 100 is data
    let mut s = server(&summary, ZeroFill::OnFault, fake, &extents);
    s.absorb_faults().unwrap();
    assert_eq!(
        s.uffd().calls,
        vec![Call::Zero {
            dst: host_of(96),
            len: 4 * PAGE
        }]
    );
}

#[tokio::test]
async fn a_zero_run_stops_at_the_region_end_and_at_an_installed_page() {
    let pages = data_pages();
    let (bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let mut fake = Fake::default();
    // Page 16380 is the 4th from the end of region A; 16383 is data.
    fake.batches.push_back(vec![host_of(16382)]);
    fake.batches.push_back(vec![host_of(16380)]);
    let mut s = server(&summary, ZeroFill::OnFault, fake, &extents);
    s.absorb_faults().unwrap();
    s.absorb_faults().unwrap();
    assert_eq!(
        s.uffd().calls,
        vec![
            Call::Zero {
                dst: host_of(16382),
                len: PAGE
            },
            Call::Zero {
                dst: host_of(16380),
                len: 2 * PAGE
            },
        ]
    );
}

#[tokio::test]
async fn a_data_page_fault_waits_and_is_served_first_when_its_chunk_arrives() {
    // One 4 MiB chunk of 1024 pages from file page 30000.. is not possible in a 96 MiB guest, so
    // use the 600-page run: its chunk is split into 256-page copies, and the fault is in the third.
    let pages = data_pages();
    let (bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let mut fake = Fake::default();
    fake.batches.push_back(vec![host_of(20000 + 520)]);
    let mut s = server(&summary, ZeroFill::OnFault, fake, &extents);
    s.absorb_faults().unwrap();
    assert_eq!(s.pending(), 1);
    assert!(
        s.uffd().calls.is_empty(),
        "a data page cannot be served before its chunk"
    );

    let data: Vec<u8> = (20000..20600u64)
        .flat_map(|p| page_bytes((p % 250 + 1) as u8))
        .collect();
    s.apply_chunk(&Chunk {
        file_offset: 20000 * PAGE,
        data: data.into(),
    })
    .unwrap();
    let calls = &s.uffd().calls;
    // Copies are cut at 256 pages: 0..256, 256..512, 512..600. The third holds the fault.
    assert_eq!(
        calls[0],
        Call::Copy {
            dst: host_of(20512),
            len: 88 * PAGE
        }
    );
    assert_eq!(calls.len(), 3);
    assert_eq!(s.pending(), 0);
    assert_eq!(s.report().copied_pages, 600);
}

#[tokio::test]
async fn a_fault_on_an_installed_page_gets_a_wake_not_a_second_install() {
    let pages = data_pages();
    let (bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let mut fake = Fake::default();
    fake.batches.push_back(vec![]);
    fake.batches.push_back(vec![host_of(2)]); // seen after the first chunk (pages 0..4) is in
    let mut s = server(&summary, ZeroFill::OnFault, fake, &extents);
    s.run(&mut reader(&bytes, &summary).await).await.unwrap();
    assert!(s.uffd().calls.contains(&Call::Wake {
        dst: host_of(2),
        len: PAGE
    }));
    assert_eq!(s.report().duplicate_faults, 1);
}

// ------------------------------------------------------------------ errors the driver sees

#[tokio::test]
async fn a_truncated_pack_ends_the_run_with_a_pack_error() {
    let pages = data_pages();
    let (bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let cut = &bytes[..bytes.len() - 100];
    let mut s = server(&summary, ZeroFill::Eager, Fake::default(), &extents);
    let e = s.run(&mut reader(cut, &summary).await).await.unwrap_err();
    assert!(matches!(e, UffdError::Pack(PackError::Truncated)), "{e}");
    assert!(s.report().copied_pages < pages.len() as u64);
    assert_eq!(
        s.report().zeroed_pages,
        0,
        "no zero fill after a failed pack"
    );
}

#[tokio::test]
async fn a_corrupt_frame_installs_nothing_from_it() {
    let pages = data_pages();
    let (mut bytes, summary) = pack_of(&pages).await;
    let extents = extents_of(&bytes, &summary).await;
    let last = bytes.len() - 1;
    bytes[last] ^= 0xff;
    let mut s = server(&summary, ZeroFill::Eager, Fake::default(), &extents);
    let e = s
        .run(&mut reader(&bytes, &summary).await)
        .await
        .unwrap_err();
    assert!(
        matches!(e, UffdError::Pack(PackError::FrameDigest { .. })),
        "{e}"
    );
    assert!(s.report().copied_pages < pages.len() as u64);
}

#[tokio::test]
async fn a_pack_that_ends_before_every_data_page_arrived_is_an_accounting_error() {
    let pages = data_pages();
    let (_, summary) = pack_of(&pages).await;
    let (other, other_summary) = pack_of(&BTreeMap::from([(0, 1u8)])).await;
    let _ = summary;
    // Layout from the big pack's extents, stream from the small one.
    let extents = vec![Extent {
        start_page: 0,
        page_count: 4,
    }];
    let mut s = server(&other_summary, ZeroFill::OnFault, Fake::default(), &extents);
    let e = s
        .run(&mut reader(&other, &other_summary).await)
        .await
        .unwrap_err();
    assert!(matches!(e, UffdError::Accounting(_)), "{e}");
}

#[test]
fn a_chunk_that_does_not_fit_the_layout_installs_nothing() {
    let extents = [Extent {
        start_page: 10,
        page_count: 4,
    }];
    let mut s = PageServer::new(
        Layout::new(two_regions(), &extents).unwrap(),
        Fake::default(),
        ZeroFill::OnFault,
    );
    let chunk = |off: u64, pages: usize| Chunk {
        file_offset: off,
        data: vec![7u8; pages * 4096].into(),
    };
    // Outside every extent, leaving its extent, unaligned, empty, partial page.
    for bad in [
        chunk(0, 1),
        chunk(9 * PAGE, 2),
        chunk(13 * PAGE, 2),
        chunk(10 * PAGE + 1, 1),
        Chunk {
            file_offset: 10 * PAGE,
            data: Vec::new().into(),
        },
        Chunk {
            file_offset: 10 * PAGE,
            data: vec![1u8; 100].into(),
        },
    ] {
        assert!(matches!(s.apply_chunk(&bad), Err(UffdError::Accounting(_))));
    }
    assert_eq!(s.uffd().calls.len(), 0);
    s.apply_chunk(&chunk(10 * PAGE, 2)).unwrap();
    // The same pages again are refused before any call is made.
    let before = s.uffd().calls.len();
    assert!(matches!(
        s.apply_chunk(&chunk(11 * PAGE, 2)),
        Err(UffdError::Accounting(_))
    ));
    assert_eq!(s.uffd().calls.len(), before);
}

#[test]
fn a_fault_outside_every_region_is_an_error() {
    let mut fake = Fake::default();
    fake.batches.push_back(vec![BASE_A - PAGE]);
    let mut s = PageServer::new(
        Layout::new(two_regions(), &[]).unwrap(),
        fake,
        ZeroFill::OnFault,
    );
    assert!(matches!(s.absorb_faults(), Err(UffdError::Layout(_))));
}

#[test]
fn a_kernel_error_ends_the_call() {
    let extents = [Extent {
        start_page: 0,
        page_count: 2,
    }];
    let fake = Fake {
        fail_copy_after: Some(0),
        ..Fake::default()
    };
    let mut s = PageServer::new(
        Layout::new(two_regions(), &extents).unwrap(),
        fake,
        ZeroFill::OnFault,
    );
    let chunk = Chunk {
        file_offset: 0,
        data: vec![1u8; 8192].into(),
    };
    let e = s.apply_chunk(&chunk).unwrap_err();
    assert!(
        matches!(
            e,
            UffdError::Os {
                errno: libc::EFAULT,
                ..
            }
        ),
        "{e}"
    );
    assert_eq!(s.report().copied_pages, 0);
}

#[test]
fn the_layout_refuses_extents_no_region_maps() {
    // A hole in the file between the regions: file pages 16384.. are not mapped.
    let regions = vec![
        Region {
            base: BASE_A,
            size: 64 * MIB,
            offset: 0,
        },
        Region {
            base: BASE_B,
            size: 32 * MIB,
            offset: 80 * MIB,
        },
    ];
    let in_hole = [Extent {
        start_page: 17000,
        page_count: 1,
    }];
    assert!(matches!(
        Layout::new(regions.clone(), &in_hole),
        Err(UffdError::Layout(_))
    ));
    let past_end = [Extent {
        start_page: 24576 + 4096,
        page_count: 1,
    }];
    assert!(matches!(
        Layout::new(regions, &past_end),
        Err(UffdError::Layout(_))
    ));
    let unsorted = [
        Extent {
            start_page: 10,
            page_count: 2,
        },
        Extent {
            start_page: 5,
            page_count: 2,
        },
    ];
    assert!(matches!(
        Layout::new(two_regions(), &unsorted),
        Err(UffdError::Layout(_))
    ));
    let overlapping = [
        Extent {
            start_page: 10,
            page_count: 5,
        },
        Extent {
            start_page: 12,
            page_count: 2,
        },
    ];
    assert!(matches!(
        Layout::new(two_regions(), &overlapping),
        Err(UffdError::Layout(_))
    ));
    let empty = [Extent {
        start_page: 10,
        page_count: 0,
    }];
    assert!(matches!(
        Layout::new(two_regions(), &empty),
        Err(UffdError::Layout(_))
    ));
}

#[test]
fn a_memory_file_hole_is_not_part_of_the_layout() {
    let regions = vec![
        Region {
            base: BASE_A,
            size: 8192,
            offset: 0,
        },
        Region {
            base: BASE_B,
            size: 8192,
            offset: 1 << 20,
        },
    ];
    let layout = Layout::new(regions, &[]).unwrap();
    assert_eq!(layout.total_pages(), 4);
    assert_eq!(layout.data_pages(), 0);
}

#[test]
fn frame_max_is_a_whole_number_of_copy_runs() {
    // Documents why one chunk is at most FRAME_MAX bytes: it splits into at most 16 copies.
    assert_eq!(u64::from(FRAME_MAX) / (COPY_MAX_PAGES * PAGE), 4);
}

// ------------------------------------------------------------------ real ioctls

struct Mapping {
    addr: u64,
    len: u64,
}

impl Mapping {
    fn new(len: u64) -> Option<Self> {
        // SAFETY: an anonymous private mapping with no address hint.
        let p = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                len as usize,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
                -1,
                0,
            )
        };
        (p != libc::MAP_FAILED).then(|| Self {
            addr: p as u64,
            len,
        })
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        // SAFETY: unmaps exactly what `new` mapped; no reader is left (tests join first).
        unsafe { libc::munmap(self.addr as *mut libc::c_void, self.len as usize) };
    }
}

/// Serves two real faults (a data page and a zero page) of an anonymous mapping.
///
/// Skipped, with a message, where the sandbox refuses `userfaultfd` (seccomp, or
/// `vm.unprivileged_userfaultfd=0` without `UFFD_USER_MODE_ONLY` support).
#[test]
fn real_userfaultfd_serves_a_data_page_and_a_zero_page() {
    let map = Mapping::new(4 * PAGE).expect("mmap");
    let uffd = match KernelUffd::open_registered(map.addr, map.len) {
        Ok(u) => u,
        Err(UffdError::Os { errno, op })
            if matches!(errno, libc::EPERM | libc::ENOSYS | libc::EACCES) =>
        {
            eprintln!(
                "SKIPPED: {op} refused by the sandbox (errno {errno}); real ioctls NOT tested"
            );
            return;
        }
        Err(e) => panic!("{e}"),
    };
    let addr = map.addr;
    let toucher = std::thread::spawn(move || {
        // SAFETY: both addresses are inside the live mapping; the reads fault into the page server.
        let data = unsafe { std::ptr::read_volatile((addr + 8) as *const u8) };
        let zero = unsafe { std::ptr::read_volatile((addr + 3 * PAGE + 8) as *const u8) };
        (data, zero)
    });
    let region = Region {
        base: map.addr,
        size: map.len,
        offset: 0,
    };
    let extents = [Extent {
        start_page: 0,
        page_count: 2,
    }];
    let mut s = PageServer::new(
        Layout::new(vec![region], &extents).unwrap(),
        uffd,
        ZeroFill::OnFault,
    );
    let data = Chunk {
        file_offset: 0,
        data: [page_bytes(0xAB), page_bytes(0xCD)].concat().into(),
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut applied = false;
    while !toucher.is_finished() {
        assert!(
            std::time::Instant::now() < deadline,
            "the faulting thread was never served"
        );
        s.absorb_faults().unwrap();
        // Hand over the chunk once the guest waits on its page.
        if !applied && s.pending() > 0 {
            s.apply_chunk(&data).unwrap();
            applied = true;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    assert_eq!(toucher.join().unwrap(), (0xAB, 0));
    assert!(applied);
    assert_eq!(s.report().zeroed_pages, 1);
    assert_eq!(s.report().copied_pages, 2);
}

//! Round-trip, tamper, truncation and arbitrary-input tests of the MPK2 pack.
#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::many_single_char_names
)]

use std::path::Path;

use proptest::prelude::*;

use super::*;

const PAGE: usize = PAGE_SIZE as usize;
/// Two pages per frame, so small inputs still span several frames.
const SMALL_FRAME: u32 = 2 * PAGE_SIZE;

fn owner() -> SnapshotOwner {
    SnapshotOwner {
        user_id: "user-1".into(),
        vm_id: "vm-1".into(),
        snapshot_id: "snap-1".into(),
    }
}

fn meta() -> PackMeta {
    PackMeta {
        owner: owner(),
        backend: "firecracker",
        compat: "fc-1.17;cpu=x".into(),
        created_at: 1_700_000_000,
    }
}

fn page(fill: u8) -> Vec<u8> {
    vec![fill; PAGE]
}

/// A memory file from per-page fills; `0` is a zero page.
fn memory(fills: &[u8]) -> Vec<u8> {
    fills.iter().flat_map(|f| page(*f)).collect()
}

/// A fill that is not compressible to nothing, so frames have real content.
fn noisy(seed: u8, pages: usize) -> Vec<u8> {
    (0..pages * PAGE)
        .map(|i| seed.wrapping_add((i as u32).wrapping_mul(2_654_435_761) as u8) | 1)
        .collect()
}

async fn pack_with(mem: &[u8], blobs: &[(&str, &[u8])], frame_max: u32) -> (Vec<u8>, PackSummary) {
    let dir = tempfile::tempdir().unwrap();
    let mem_path = dir.path().join("mem");
    std::fs::write(&mem_path, mem).unwrap();
    let mut state = Vec::new();
    let mut paths = Vec::new();
    for (i, (name, data)) in blobs.iter().enumerate() {
        let p = dir.path().join(format!("blob{i}"));
        std::fs::write(&p, data).unwrap();
        paths.push((*name, p));
    }
    for (name, p) in &paths {
        state.push((*name, p.as_path()));
    }
    let spool = dir.path().join("spool");
    let mut out = Vec::new();
    let summary = write_pack_with(&mem_path, &state, &meta(), &spool, &mut out, frame_max)
        .await
        .unwrap();
    assert!(!spool.exists(), "the spool file must be removed");
    assert_eq!(summary.bytes, out.len() as u64);
    (out, summary)
}

async fn pack(mem: &[u8]) -> (Vec<u8>, PackSummary) {
    pack_with(mem, &[], SMALL_FRAME).await
}

/// Reads a whole pack and rebuilds the memory file, asserting the chunk invariants.
async fn unpack(bytes: &[u8], digest: Digest32) -> Result<Vec<u8>, PackError> {
    let mut r = PackReader::open(bytes, digest, &owner()).await?;
    let mut mem = vec![0u8; to_usize(r.manifest().mem_size)?];
    let mut last_end = 0u64;
    while let Some(c) = r.next_chunk().await? {
        assert_eq!(c.file_offset % u64::from(PAGE_SIZE), 0);
        assert_eq!(c.data.len() % PAGE, 0);
        assert!(!c.data.is_empty());
        assert!(c.file_offset >= last_end, "chunks ascend and never overlap");
        last_end = c.file_offset + c.data.len() as u64;
        let start = to_usize(c.file_offset)?;
        mem[start..start + c.data.len()].copy_from_slice(&c.data);
    }
    Ok(mem)
}

fn run<F: std::future::Future>(f: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(f)
}

fn arb_memory() -> impl Strategy<Value = Vec<u8>> {
    // Mostly zero pages, some distinct fills, up to 40 pages.
    proptest::collection::vec(prop_oneof![4 => Just(0u8), 3 => 1u8..=255], 0..40)
        .prop_map(|fills| memory(&fills))
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn round_trip_is_byte_identical(mem in arb_memory(), frame_pages in 1u32..5) {
        run(async {
            let (bytes, s) = pack_with(&mem, &[], frame_pages * PAGE_SIZE).await;
            let back = unpack(&bytes, s.manifest_sha256).await.unwrap();
            prop_assert_eq!(back, mem);
            Ok(())
        })?;
    }

    #[test]
    fn arbitrary_bytes_never_panic_the_reader(data in proptest::collection::vec(any::<u8>(), 0..512)) {
        run(async {
            let _ = PackReader::open(data.as_slice(), [0; 32], &owner()).await;
        });
    }

    #[test]
    fn arbitrary_bytes_after_a_valid_digest_never_panic(
        tail in proptest::collection::vec(any::<u8>(), 0..300),
        major in prop_oneof![Just(2u16), any::<u16>()],
        manifest_len in 0u32..400,
    ) {
        // A header that matches the expected digest, so the fuzz reaches the manifest parser.
        let manifest: Vec<u8> = tail.iter().copied().take(manifest_len as usize).collect();
        let digest = sha256(&manifest);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&MAGIC);
        bytes.extend_from_slice(&major.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&(HEADER_FIXED as u32).to_le_bytes());
        bytes.extend_from_slice(&PAGE_SIZE.to_le_bytes());
        bytes.extend_from_slice(&0u64.to_le_bytes());
        bytes.extend_from_slice(&(manifest.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&digest);
        bytes.extend_from_slice(&manifest);
        bytes.extend_from_slice(&tail);
        run(async {
            if let Ok(mut r) = PackReader::open(bytes.as_slice(), digest, &owner()).await {
                while let Ok(Some(_)) = r.next_chunk().await {}
            }
        });
    }

    #[test]
    fn any_single_byte_change_is_caught_or_harmless(
        mem in arb_memory(), at in any::<prop::sample::Index>(), delta in 1u8..=255,
    ) {
        run(async {
            let (mut bytes, s) = pack_with(&mem, &[("vmstate", b"state-bytes")], SMALL_FRAME).await;
            let i = at.index(bytes.len());
            bytes[i] ^= delta;
            // Either some typed error, or (only for the minor version and header padding) the
            // very same memory; never different bytes and never a panic.
            if let Ok(back) = unpack(&bytes, s.manifest_sha256).await {
                prop_assert_eq!(back, mem);
            }
            Ok(())
        })?;
    }
}

#[tokio::test]
async fn empty_and_all_zero_memory_have_no_frames() {
    for mem in [Vec::new(), memory(&[0, 0, 0])] {
        let (bytes, s) = pack(&mem).await;
        assert_eq!((s.nonzero_pages, s.extents), (0, 0));
        let r = PackReader::open(bytes.as_slice(), s.manifest_sha256, &owner())
            .await
            .unwrap();
        assert_eq!(r.manifest().frames.len(), 0);
        assert_eq!(unpack(&bytes, s.manifest_sha256).await.unwrap(), mem);
    }
}

#[tokio::test]
async fn two_region_layout_round_trips_with_exact_offsets() {
    // Two guest regions in one memory file, as Firecracker lays them out around the PCI hole:
    // pages 0..4 and 12..17, with zeroes (not yet touched pages) between and after.
    let mut mem = vec![0u8; 24 * PAGE];
    let (a, b) = (noisy(1, 4), noisy(7, 5));
    mem[..4 * PAGE].copy_from_slice(&a);
    mem[12 * PAGE..17 * PAGE].copy_from_slice(&b);
    let (bytes, s) = pack(&mem).await;
    assert_eq!((s.nonzero_pages, s.extents), (9, 2));
    let mut r = PackReader::open(bytes.as_slice(), s.manifest_sha256, &owner())
        .await
        .unwrap();
    assert_eq!(
        r.manifest().extents,
        vec![
            Extent {
                start_page: 0,
                page_count: 4
            },
            Extent {
                start_page: 12,
                page_count: 5
            }
        ]
    );
    let mut seen = Vec::new();
    while let Some(c) = r.next_chunk().await.unwrap() {
        seen.push((c.file_offset, c.data.len()));
    }
    // Frames hold two pages, and a frame spanning the two extents is cut at the gap.
    assert!(seen.iter().all(|(off, len)| {
        let (s, e) = (*off, off + *len as u64);
        (e <= 4 * PAGE as u64) || (s >= 12 * PAGE as u64 && e <= 17 * PAGE as u64)
    }));
    assert_eq!(unpack(&bytes, s.manifest_sha256).await.unwrap(), mem);
}

#[tokio::test]
async fn state_blobs_come_first_and_are_verified() {
    let mem = noisy(3, 5);
    let (bytes, s) = pack_with(
        &mem,
        &[("vmstate", b"VMSTATE"), ("devices", b"DEV")],
        SMALL_FRAME,
    )
    .await;
    let mut r = PackReader::open(bytes.as_slice(), s.manifest_sha256, &owner())
        .await
        .unwrap();
    assert_eq!(&r.state_blob("devices").await.unwrap()[..], b"DEV");
    // `vmstate` was read past to reach `devices`.
    assert!(matches!(
        r.state_blob("vmstate").await,
        Err(PackError::MissingBlob(_))
    ));
    assert!(matches!(
        r.state_blob("nope").await,
        Err(PackError::MissingBlob(_))
    ));
    let mut got = 0;
    while let Some(c) = r.next_chunk().await.unwrap() {
        got += c.data.len();
    }
    assert_eq!(got, mem.len());
    // After the data started, blobs are gone.
    assert!(matches!(
        r.state_blob("devices").await,
        Err(PackError::MissingBlob(_))
    ));
}

#[tokio::test]
async fn flipped_frame_byte_gives_frame_digest_before_that_frames_chunks() {
    let mem = noisy(9, 6);
    let (mut bytes, s) = pack(&mem).await;
    let r = PackReader::open(bytes.as_slice(), s.manifest_sha256, &owner())
        .await
        .unwrap();
    let frames = r.manifest().frames.clone();
    assert_eq!(frames.len(), 3);
    let data_start = bytes.len()
        - frames
            .iter()
            .map(|f| f.compressed_len as usize)
            .sum::<usize>();
    // Flip one byte inside frame 1.
    bytes[data_start + frames[0].compressed_len as usize + 1] ^= 0x40;
    let mut r = PackReader::open(bytes.as_slice(), s.manifest_sha256, &owner())
        .await
        .unwrap();
    let first = r.next_chunk().await.unwrap().expect("frame 0 is intact");
    assert_eq!(first.file_offset, 0);
    assert!(matches!(
        r.next_chunk().await,
        Err(PackError::FrameDigest { index: 1 })
    ));
    // The reader does not continue after a failure.
    assert!(matches!(r.next_chunk().await, Err(PackError::Poisoned)));
}

#[tokio::test]
async fn flipped_manifest_or_header_digest_gives_manifest_digest() {
    let (bytes, s) = pack(&noisy(2, 3)).await;
    for at in [HEADER_FIXED, HEADER_FIXED + 20, 28, 40, 59] {
        let mut bad = bytes.clone();
        bad[at] ^= 1;
        let err = PackReader::open(bad.as_slice(), s.manifest_sha256, &owner())
            .await
            .unwrap_err();
        assert!(
            matches!(err, PackError::ManifestDigest),
            "offset {at}: {err:?}"
        );
    }
}

#[tokio::test]
async fn a_pack_that_hashes_differently_from_the_stored_digest_is_refused() {
    let (bytes, s) = pack(&noisy(2, 3)).await;
    let (other, _) = pack(&noisy(5, 3)).await;
    // A self-consistent pack from elsewhere, whose digest is not the one Postgres holds.
    let err = PackReader::open(other.as_slice(), s.manifest_sha256, &owner())
        .await
        .unwrap_err();
    assert!(matches!(err, PackError::ManifestDigest));
    assert!(
        PackReader::open(bytes.as_slice(), s.manifest_sha256, &owner())
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn wrong_owner_is_refused_for_each_field() {
    let (bytes, s) = pack(&noisy(2, 3)).await;
    for who in [
        SnapshotOwner {
            user_id: "other".into(),
            ..owner()
        },
        SnapshotOwner {
            vm_id: "other".into(),
            ..owner()
        },
        SnapshotOwner {
            snapshot_id: "other".into(),
            ..owner()
        },
    ] {
        let err = PackReader::open(bytes.as_slice(), s.manifest_sha256, &who)
            .await
            .unwrap_err();
        assert!(matches!(err, PackError::OwnerMismatch));
    }
}

#[tokio::test]
async fn every_truncation_is_refused_and_never_yields_a_wrong_byte() {
    let mem = noisy(4, 5);
    let (bytes, s) = pack_with(&mem, &[("vmstate", b"VMSTATE")], SMALL_FRAME).await;
    for cut in 0..bytes.len() {
        let short = &bytes[..cut];
        let result = async {
            let mut r = PackReader::open(short, s.manifest_sha256, &owner()).await?;
            r.state_blob("vmstate").await?;
            while r.next_chunk().await?.is_some() {}
            Ok::<(), PackError>(())
        }
        .await;
        assert!(
            matches!(result, Err(PackError::Truncated)),
            "cut {cut}: {result:?}"
        );
    }
    assert!(unpack(&bytes, s.manifest_sha256).await.is_ok());
}

#[tokio::test]
async fn trailing_bytes_after_the_last_frame_are_not_read() {
    let mem = noisy(4, 3);
    let (mut bytes, s) = pack(&mem).await;
    bytes.extend_from_slice(b"garbage");
    assert_eq!(unpack(&bytes, s.manifest_sha256).await.unwrap(), mem);
}

#[tokio::test]
async fn bad_magic_and_unsupported_major_are_typed() {
    let (bytes, s) = pack(&noisy(1, 2)).await;
    let mut bad = bytes.clone();
    bad[..4].copy_from_slice(b"MPK1");
    assert!(matches!(
        PackReader::open(bad.as_slice(), s.manifest_sha256, &owner()).await,
        Err(PackError::BadMagic)
    ));
    let mut v3 = bytes.clone();
    v3[4..6].copy_from_slice(&3u16.to_le_bytes());
    assert!(matches!(
        PackReader::open(v3.as_slice(), s.manifest_sha256, &owner()).await,
        Err(PackError::UnsupportedMajor(3))
    ));
    // A later minor version is accepted.
    let mut v2_1 = bytes;
    v2_1[6..8].copy_from_slice(&1u16.to_le_bytes());
    assert!(
        PackReader::open(v2_1.as_slice(), s.manifest_sha256, &owner())
            .await
            .is_ok()
    );
}

fn header(manifest_len: u32, digest: Digest32, header_len: u32) -> Vec<u8> {
    let mut h = Vec::new();
    h.extend_from_slice(&MAGIC);
    h.extend_from_slice(&FORMAT_MAJOR.to_le_bytes());
    h.extend_from_slice(&0u16.to_le_bytes());
    h.extend_from_slice(&header_len.to_le_bytes());
    h.extend_from_slice(&PAGE_SIZE.to_le_bytes());
    h.extend_from_slice(&0u64.to_le_bytes());
    h.extend_from_slice(&manifest_len.to_le_bytes());
    h.extend_from_slice(&digest);
    h
}

#[tokio::test]
async fn lengths_are_bounded_before_anything_is_read_or_allocated() {
    let d = [7u8; 32];
    for (manifest_len, header_len) in [
        (MANIFEST_MAX + 1, 60),
        (u32::MAX, 60),
        (0, 60),
        (10, 59),
        (10, HEADER_MAX + 1),
    ] {
        let h = header(manifest_len, d, header_len);
        let err = PackReader::open(h.as_slice(), d, &owner())
            .await
            .unwrap_err();
        assert!(
            matches!(err, PackError::Bounds(_)),
            "{manifest_len}/{header_len}: {err:?}"
        );
    }
    // A manifest as long as the cap, on a stream that has nothing: refused as truncated,
    // after reading only what arrived.
    let h = header(MANIFEST_MAX, d, 60);
    assert!(matches!(
        PackReader::open(h.as_slice(), d, &owner()).await,
        Err(PackError::Truncated)
    ));
}

/// Builds a manifest, hashes it and opens a reader over it, for tables that break a rule.
async fn open_with(m: &Manifest) -> Result<(), PackError> {
    let body = encode_manifest(m).unwrap();
    let d = sha256(&body);
    let mut h = header(body.len() as u32, d, 60);
    h[16..24].copy_from_slice(&m.mem_size.to_le_bytes());
    h.extend_from_slice(&body);
    PackReader::open(h.as_slice(), d, &owner())
        .await
        .map(|_| ())
}

fn base_manifest() -> Manifest {
    Manifest {
        page_size: PAGE_SIZE,
        mem_size: 16 * u64::from(PAGE_SIZE),
        owner: owner(),
        backend: "firecracker".into(),
        compat: String::new(),
        created_at: 0,
        extents: vec![Extent {
            start_page: 2,
            page_count: 2,
        }],
        frames: vec![FrameEntry {
            uncompressed_len: 2 * PAGE_SIZE,
            compressed_len: 100,
            sha256: [0; 32],
        }],
        blobs: vec![],
    }
}

#[tokio::test]
async fn manifest_tables_that_break_a_rule_are_bounds_errors() {
    open_with(&base_manifest()).await.unwrap();
    let mut cases: Vec<(&str, Manifest)> = Vec::new();
    let mut m = base_manifest();
    m.extents = vec![Extent {
        start_page: 15,
        page_count: 2,
    }];
    cases.push(("extent past mem_size", m));
    let mut m = base_manifest();
    m.extents = vec![Extent {
        start_page: u64::MAX,
        page_count: 2,
    }];
    cases.push(("extent overflow", m));
    let mut m = base_manifest();
    m.extents = vec![
        Extent {
            start_page: 5,
            page_count: 1,
        },
        Extent {
            start_page: 2,
            page_count: 1,
        },
    ];
    cases.push(("unsorted", m));
    let mut m = base_manifest();
    m.extents = vec![
        Extent {
            start_page: 2,
            page_count: 2,
        },
        Extent {
            start_page: 3,
            page_count: 1,
        },
    ];
    cases.push(("overlap", m));
    let mut m = base_manifest();
    m.extents = vec![Extent {
        start_page: 2,
        page_count: 0,
    }];
    cases.push(("empty extent", m));
    let mut m = base_manifest();
    m.frames[0].uncompressed_len = FRAME_MAX + PAGE_SIZE;
    cases.push(("frame over 4 MiB", m));
    let mut m = base_manifest();
    m.frames[0].uncompressed_len = PAGE_SIZE;
    cases.push(("frames do not add up", m));
    let mut m = base_manifest();
    m.frames[0].compressed_len = COMPRESSED_MAX + 1;
    cases.push(("compressed frame too large", m));
    let mut m = base_manifest();
    m.page_size = 2 << 20;
    cases.push(("page size", m));
    let mut m = base_manifest();
    m.blobs = vec![BlobEntry {
        name: "a".into(),
        len: BLOB_MAX + 1,
        sha256: [0; 32],
    }];
    cases.push(("blob too large", m));
    let dup = BlobEntry {
        name: "a".into(),
        len: 1,
        sha256: [0; 32],
    };
    let mut m = base_manifest();
    m.blobs = vec![dup.clone(), dup];
    cases.push(("duplicate blob", m));
    for (what, m) in cases {
        let err = open_with(&m).await.unwrap_err();
        assert!(matches!(err, PackError::Bounds(_)), "{what}: {err:?}");
    }
}

#[tokio::test]
async fn a_table_count_larger_than_the_manifest_is_refused_without_allocating() {
    let mut body = encode_manifest(&base_manifest()).unwrap();
    // Patch the extent count (after page_size, mem_size, five strings and created_at).
    let at = 4
        + 8
        + 2
        + "user-1".len()
        + 2
        + "vm-1".len()
        + 2
        + "snap-1".len()
        + 2
        + "firecracker".len()
        + 2
        + 8;
    body[at..at + 4].copy_from_slice(&u32::MAX.to_le_bytes());
    let d = sha256(&body);
    let mut h = header(body.len() as u32, d, 60);
    h.extend_from_slice(&body);
    let err = PackReader::open(h.as_slice(), d, &owner())
        .await
        .unwrap_err();
    assert!(matches!(err, PackError::Malformed(_)), "{err:?}");
}

#[tokio::test]
async fn a_frame_that_lies_about_its_size_is_a_decompress_error() {
    // A frame with a valid digest whose content is not zstd for the declared size.
    let good = zstd::bulk::compress(&page(7), 1).unwrap();
    let mut m = base_manifest();
    m.extents = vec![Extent {
        start_page: 0,
        page_count: 2,
    }];
    m.frames = vec![FrameEntry {
        uncompressed_len: 2 * PAGE_SIZE,
        compressed_len: good.len() as u32,
        sha256: sha256(&good),
    }];
    let body = encode_manifest(&m).unwrap();
    let d = sha256(&body);
    let mut bytes = header(body.len() as u32, d, 60);
    bytes[16..24].copy_from_slice(&m.mem_size.to_le_bytes());
    bytes.extend_from_slice(&body);
    bytes.extend_from_slice(&good);
    let mut r = PackReader::open(bytes.as_slice(), d, &owner())
        .await
        .unwrap();
    assert!(matches!(
        r.next_chunk().await,
        Err(PackError::Decompress { index: 0 })
    ));
}

#[tokio::test]
async fn unaligned_memory_and_existing_spool_are_refused_and_the_spool_is_kept_or_removed_correctly(
) {
    let dir = tempfile::tempdir().unwrap();
    let mem = dir.path().join("mem");
    let spool = dir.path().join("spool");
    std::fs::write(&mem, vec![1u8; PAGE + 1]).unwrap();
    let err = write_pack(&mem, &[], &meta(), &spool, Vec::new())
        .await
        .unwrap_err();
    assert!(matches!(err, PackError::Bounds(_)));
    assert!(!spool.exists(), "a failed pass leaves no spool behind");

    std::fs::write(&mem, noisy(1, 2)).unwrap();
    std::fs::write(&spool, b"someone else's file").unwrap();
    assert!(write_pack(&mem, &[], &meta(), &spool, Vec::new())
        .await
        .is_err());
    // The pack did not create it, so it must not delete it.
    assert_eq!(std::fs::read(&spool).unwrap(), b"someone else's file");
}

#[test]
fn spool_is_private_to_the_owner() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (mem, spool) = (dir.path().join("mem"), dir.path().join("spool"));
    std::fs::write(&mem, noisy(1, 2)).unwrap();
    spool_frames(&mem, &spool, PAGE).unwrap();
    let mode = std::fs::metadata(&spool).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
}

#[tokio::test]
async fn a_state_blob_over_the_cap_is_refused_on_write() {
    let dir = tempfile::tempdir().unwrap();
    let (mem, blob) = (dir.path().join("mem"), dir.path().join("blob"));
    std::fs::write(&mem, noisy(1, 1)).unwrap();
    std::fs::File::create(&blob)
        .unwrap()
        .set_len(BLOB_MAX + 1)
        .unwrap();
    let err = write_pack(
        &mem,
        &[("big", &blob)],
        &meta(),
        &dir.path().join("s"),
        Vec::new(),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, PackError::Bounds(_)));
}

/// MPK1 as the Python spike wrote it: `<4sQQI` header, `<QQ` extents, and one zstd stream.
fn mpk1_files(mem: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let mut ext: Vec<(u64, u64)> = Vec::new();
    let mut data = Vec::new();
    for (i, p) in mem.chunks(PAGE).enumerate() {
        if p.iter().any(|b| *b != 0) {
            match ext.last_mut() {
                Some((s, n)) if *s + *n == i as u64 => *n += 1,
                _ => ext.push((i as u64, 1)),
            }
            data.extend_from_slice(p);
        }
    }
    let mut idx = Vec::new();
    idx.extend_from_slice(b"MPK1");
    idx.extend_from_slice(&u64::from(PAGE_SIZE).to_le_bytes());
    idx.extend_from_slice(&(mem.len() as u64).to_le_bytes());
    idx.extend_from_slice(&(ext.len() as u32).to_le_bytes());
    for (s, n) in ext {
        idx.extend_from_slice(&s.to_le_bytes());
        idx.extend_from_slice(&n.to_le_bytes());
    }
    (idx, zstd::encode_all(data.as_slice(), -1).unwrap())
}

/// Test-only MPK1 to MPK2 converter: rebuilds the sparse memory file, then packs it.
async fn mpk1_to_mpk2(idx: &[u8], zst: &[u8], dir: &Path) -> (Vec<u8>, PackSummary) {
    assert_eq!(&idx[..4], b"MPK1");
    let size = u64::from_le_bytes(idx[12..20].try_into().unwrap());
    let n = u32::from_le_bytes(idx[20..24].try_into().unwrap()) as usize;
    let mut mem = vec![0u8; size as usize];
    let data = zstd::decode_all(zst).unwrap();
    let mut at = 0;
    for i in 0..n {
        let e = &idx[24 + i * 16..40 + i * 16];
        let start = u64::from_le_bytes(e[..8].try_into().unwrap()) as usize * PAGE;
        let len = u64::from_le_bytes(e[8..].try_into().unwrap()) as usize * PAGE;
        mem[start..start + len].copy_from_slice(&data[at..at + len]);
        at += len;
    }
    let (mem_path, spool) = (dir.join("mpk1-mem"), dir.join("mpk1-spool"));
    std::fs::write(&mem_path, &mem).unwrap();
    let mut out = Vec::new();
    let s = write_pack(&mem_path, &[], &meta(), &spool, &mut out)
        .await
        .unwrap();
    (out, s)
}

#[tokio::test]
async fn spike_fixtures_convert_to_mpk2_and_the_reader_rejects_mpk1() {
    let mut mem = vec![0u8; 20 * PAGE];
    mem[3 * PAGE..6 * PAGE].copy_from_slice(&noisy(1, 3));
    mem[14 * PAGE..15 * PAGE].copy_from_slice(&noisy(2, 1));
    let (idx, zst) = mpk1_files(&mem);
    let dir = tempfile::tempdir().unwrap();
    let (mpk2, s) = mpk1_to_mpk2(&idx, &zst, dir.path()).await;
    assert_eq!(unpack(&mpk2, s.manifest_sha256).await.unwrap(), mem);
    assert!(matches!(
        PackReader::open(idx.as_slice(), s.manifest_sha256, &owner()).await,
        Err(PackError::BadMagic)
    ));
}

/// The 4 GiB size comparison with the Python tool needs the file and about a minute; run it
/// by hand with `cargo test -p computer-runtime snapshot_pack -- --ignored`.
#[tokio::test]
#[ignore = "4 GiB sparse file; compares sizes with fc_mempack.py by hand"]
async fn large_sparse_memory_file_packs_to_the_non_zero_bytes_only() {
    let dir = tempfile::tempdir().unwrap();
    let mem = dir.path().join("mem");
    let f = std::fs::File::create(&mem).unwrap();
    f.set_len(4 << 30).unwrap();
    let mut w = std::fs::OpenOptions::new().write(true).open(&mem).unwrap();
    std::io::Seek::seek(&mut w, std::io::SeekFrom::Start(1 << 30)).unwrap();
    for i in 0..4096u32 {
        w.write_all(&noisy(i as u8, 16)).unwrap();
    }
    let s = write_pack(&mem, &[], &meta(), &dir.path().join("s"), tokio::io::sink())
        .await
        .unwrap();
    assert_eq!(s.nonzero_pages, 4096 * 16);
    assert!(s.bytes < 4096 * 16 * PAGE as u64 + (1 << 20));
}

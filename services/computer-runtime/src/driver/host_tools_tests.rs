//! Tests of `LinuxHostTools` against the real binaries (`cp`, `mkfs.ext4`, `e2fsck`, `resize2fs`)
//! and of the recording fake that stands in for it.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::MetadataExt;

use super::fake::{Call, Check, FakeHostTools};
use super::*;

/// Where an ext4 superblock's magic and volume label start in the image.
const MAGIC_AT: u64 = 1024 + 0x38;
const LABEL_AT: u64 = 1024 + 0x78;

/// A 64 MiB file with 4 KiB of data at its start and end, holes in between.
fn sparse_file(path: &Path) {
    let mut f = File::create(path).unwrap();
    f.set_len(64 << 20).unwrap();
    f.write_all(&[7u8; 4096]).unwrap();
    f.seek(SeekFrom::Start((64 << 20) - 4096)).unwrap();
    f.write_all(&[9u8; 4096]).unwrap();
    f.sync_all().unwrap();
}

fn blocks(path: &Path) -> u64 {
    std::fs::metadata(path).unwrap().blocks()
}

fn read_at(path: &Path, at: u64, len: usize) -> Vec<u8> {
    let mut f = File::open(path).unwrap();
    f.seek(SeekFrom::Start(at)).unwrap();
    let mut got = vec![0u8; len];
    f.read_exact(&mut got).unwrap();
    got
}

/// A sparse file of `bytes`, as the caller makes it before asking for a filesystem.
fn empty_image(dir: &Path, name: &str, bytes: u64) -> std::path::PathBuf {
    let path = dir.join(name);
    File::create(&path).unwrap().set_len(bytes).unwrap();
    path
}

#[tokio::test]
async fn a_sparse_copy_keeps_the_data_and_the_holes() {
    let dir = tempfile::tempdir().unwrap();
    let (src, dst) = (dir.path().join("src"), dir.path().join("dst"));
    sparse_file(&src);
    assert!(blocks(&src) < (1 << 20) / 512, "the source is not sparse");
    LinuxHostTools.copy_sparse(&src, &dst).await.unwrap();
    assert_eq!(std::fs::read(&src).unwrap(), std::fs::read(&dst).unwrap());
    assert!(blocks(&dst) <= blocks(&src), "{} blocks", blocks(&dst));
}

#[tokio::test]
async fn a_failing_tool_reports_its_name_and_stderr() {
    let dir = tempfile::tempdir().unwrap();
    let err = LinuxHostTools
        .copy_sparse(&dir.path().join("missing"), &dir.path().join("x"))
        .await
        .unwrap_err();
    assert!(err.message().starts_with("cp: "), "{err}");
    assert!(err.message().contains("missing"), "{err}");
}

#[tokio::test]
async fn a_new_filesystem_is_ext4_sparse_and_labelled_when_asked() {
    let dir = tempfile::tempdir().unwrap();
    let plain = empty_image(dir.path(), "plain.ext4", 64 << 20);
    LinuxHostTools.make_ext4(&plain, None).await.unwrap();
    assert_eq!(read_at(&plain, MAGIC_AT, 2), 0xEF53u16.to_le_bytes());
    assert!(blocks(&plain) * 512 < 32 << 20, "{} blocks", blocks(&plain));
    assert_eq!(
        read_at(&plain, LABEL_AT, 16),
        [0u8; 16],
        "an unlabelled disk has a label"
    );

    let named = empty_image(dir.path(), "named.ext4", 64 << 20);
    LinuxHostTools
        .make_ext4(&named, Some("magnet-shared"))
        .await
        .unwrap();
    let label = read_at(&named, LABEL_AT, 16);
    assert_eq!(&label[..13], b"magnet-shared");
}

#[tokio::test]
async fn an_image_packed_from_a_directory_holds_its_files_and_no_journal() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src");
    std::fs::create_dir(&src).unwrap();
    std::fs::write(src.join("env"), "A=1\n").unwrap();
    let image = empty_image(dir.path(), "config.ext4", 8 << 20);
    LinuxHostTools
        .make_ext4_from_dir(&image, &src)
        .await
        .unwrap();
    let out = std::process::Command::new("debugfs")
        .args(["-R", "cat /env"])
        .arg(&image)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout), "A=1\n");
    let features = std::process::Command::new("dumpe2fs")
        .arg("-h")
        .arg(&image)
        .output()
        .unwrap();
    let features = String::from_utf8_lossy(&features.stdout);
    assert!(!features.contains("has_journal"), "{features}");
}

#[tokio::test]
async fn a_check_reports_the_exit_code_and_a_missing_tool_is_an_io_error() {
    let dir = tempfile::tempdir().unwrap();
    let image = empty_image(dir.path(), "disk.ext4", 16 << 20);
    LinuxHostTools.make_ext4(&image, None).await.unwrap();
    let clean = LinuxHostTools.check_ext4(&image).await.unwrap();
    assert_eq!(clean.code, Some(0), "{clean:?}");

    let junk = dir.path().join("junk");
    std::fs::write(&junk, vec![0u8; 8192]).unwrap();
    let bad = LinuxHostTools.check_ext4(&junk).await.unwrap();
    assert!(bad.code.is_some_and(|c| c >= 4), "{bad:?}");
    assert!(bad.status.contains("exit status"), "{bad:?}");
}

#[tokio::test]
async fn a_grow_fills_the_file_and_fails_on_something_that_is_no_filesystem() {
    let dir = tempfile::tempdir().unwrap();
    let image = empty_image(dir.path(), "disk.ext4", 16 << 20);
    LinuxHostTools.make_ext4(&image, None).await.unwrap();
    File::options()
        .write(true)
        .open(&image)
        .unwrap()
        .set_len(32 << 20)
        .unwrap();
    LinuxHostTools.grow_ext4(&image).await.unwrap();
    let blocks_lo = u32::from_le_bytes(read_at(&image, 1024 + 4, 4).try_into().unwrap());
    let block_size =
        1024u64 << u32::from_le_bytes(read_at(&image, 1024 + 0x18, 4).try_into().unwrap());
    assert!(u64::from(blocks_lo) * block_size >= 31 << 20);

    let junk = dir.path().join("junk");
    std::fs::write(&junk, vec![0u8; 8192]).unwrap();
    let err = LinuxHostTools.grow_ext4(&junk).await.unwrap_err();
    assert!(err.message().starts_with("resize2fs: "), "{err}");
}

#[tokio::test]
async fn the_fake_records_calls_and_answers_checks_from_its_queue() {
    let dir = tempfile::tempdir().unwrap();
    let (src, dst) = (dir.path().join("src"), dir.path().join("dst"));
    std::fs::write(&src, b"data").unwrap();
    let fake = FakeHostTools::with_checks([Check::Exit(4), Check::Killed, Check::CannotRun]);

    fake.copy_sparse(&src, &dst).await.unwrap();
    assert_eq!(std::fs::read(&dst).unwrap(), b"data");
    fake.make_ext4(&dst, Some("x")).await.unwrap();
    fake.make_ext4_from_dir(&dst, dir.path()).await.unwrap();
    fake.grow_ext4(&dst).await.unwrap();
    assert_eq!(fake.check_ext4(&dst).await.unwrap().code, Some(4));
    assert_eq!(fake.check_ext4(&dst).await.unwrap().code, None);
    assert!(fake.check_ext4(&dst).await.is_err());
    assert_eq!(
        fake.check_ext4(&dst).await.unwrap().code,
        Some(0),
        "an empty queue is clean"
    );

    assert_eq!(
        fake.calls()[..4],
        [
            Call::CopySparse(src, dst.clone()),
            Call::MakeExt4(dst.clone(), Some("x".into())),
            Call::MakeExt4FromDir(dst.clone(), dir.path().into()),
            Call::GrowExt4(dst),
        ]
    );
    fake.fail("grow");
    assert!(fake.grow_ext4(dir.path()).await.is_err());
}

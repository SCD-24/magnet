use std::ffi::OsStr;

use super::*;
use crate::driver::host_tools::run;
use crate::driver::host_tools::LinuxHostTools;
use crate::driver::DriverErrorKind;
use tokio::process::Command;

const GIB: u64 = 1 << GIB_SHIFT;
const MARKER: &str = "marker.txt";
const TEXT: &str = "the workspace survives";

/// A real 1 GiB ext4 volume holding a marker file, written with `debugfs`.
async fn volume(dir: &Path) -> std::path::PathBuf {
    let vol = dir.join("workspace.ext4");
    files::create_volume(&LinuxHostTools, &vol, GIB)
        .await
        .unwrap();
    let source = dir.join("source");
    std::fs::write(&source, TEXT).unwrap();
    let write = format!("write {} {MARKER}", source.display());
    let args: [&OsStr; 4] = [
        OsStr::new("-w"),
        OsStr::new("-R"),
        OsStr::new(&write),
        vol.as_os_str(),
    ];
    run("debugfs", &args).await.unwrap();
    vol
}

/// The marker, read back with `debugfs`.
async fn marker(vol: &Path) -> String {
    let cat = format!("cat {MARKER}");
    let out = Command::new("debugfs")
        .args(["-R", &cat])
        .arg(vol)
        .output()
        .await
        .unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn file_len(vol: &Path) -> u64 {
    std::fs::metadata(vol).unwrap().len()
}

#[tokio::test]
async fn a_grow_keeps_the_data_and_fills_the_new_size() {
    let dir = tempfile::tempdir().unwrap();
    let vol = volume(dir.path()).await;
    assert_eq!(filesystem_gib(&vol).unwrap(), Some(1));

    grow_volume(&LinuxHostTools, &vol, 3 * GIB, GROW_TIMEOUT)
        .await
        .unwrap();

    assert_eq!(file_len(&vol), 3 * GIB);
    assert_eq!(filesystem_bytes(&vol).unwrap(), Some(3 * GIB));
    assert_eq!(filesystem_gib(&vol).unwrap(), Some(3));
    assert_eq!(marker(&vol).await, TEXT);
}

#[tokio::test]
async fn a_smaller_target_never_shrinks() {
    let dir = tempfile::tempdir().unwrap();
    let vol = volume(dir.path()).await;
    grow_volume(&LinuxHostTools, &vol, 2 * GIB, GROW_TIMEOUT)
        .await
        .unwrap();
    grow_volume(&LinuxHostTools, &vol, GIB, GROW_TIMEOUT)
        .await
        .unwrap();
    assert_eq!(file_len(&vol), 2 * GIB);
    assert_eq!(filesystem_bytes(&vol).unwrap(), Some(2 * GIB));
    assert_eq!(marker(&vol).await, TEXT);
}

#[tokio::test]
async fn a_crash_after_the_file_was_extended_is_finished_on_the_next_boot() {
    let dir = tempfile::tempdir().unwrap();
    let vol = volume(dir.path()).await;
    extend(&vol, 2 * GIB).unwrap();
    assert!(filesystem_bytes(&vol).unwrap().unwrap() <= GIB);

    grow_volume(&LinuxHostTools, &vol, GIB, GROW_TIMEOUT)
        .await
        .unwrap();

    assert_eq!(file_len(&vol), 2 * GIB, "the larger file stands");
    assert_eq!(filesystem_bytes(&vol).unwrap(), Some(2 * GIB));
    assert_eq!(marker(&vol).await, TEXT);
}

/// When the file was last written; `e2fsck -f` writes the superblock even of a clean filesystem.
fn written_at(path: &Path) -> std::time::SystemTime {
    std::fs::metadata(path).unwrap().modified().unwrap()
}

/// Dates the file at `path` back to the epoch, so any write moves its time.
fn date_back(path: &Path) {
    let file = std::fs::File::options().write(true).open(path).unwrap();
    file.set_modified(std::time::UNIX_EPOCH).unwrap();
}

#[tokio::test]
async fn a_volume_at_its_size_runs_no_tools() {
    let dir = tempfile::tempdir().unwrap();
    let vol = volume(dir.path()).await;
    date_back(&vol);
    // Not an ext filesystem, not to be grown: nothing to do, and no tool would accept it.
    let junk = dir.path().join("junk");
    std::fs::write(&junk, b"junk").unwrap();
    grow_volume(&LinuxHostTools, &junk, 4, GROW_TIMEOUT)
        .await
        .unwrap();
    assert_eq!(std::fs::read(&junk).unwrap(), b"junk");
    grow_volume(&LinuxHostTools, &vol, GIB, GROW_TIMEOUT)
        .await
        .unwrap();
    assert_eq!(
        written_at(&vol),
        std::time::UNIX_EPOCH,
        "no tool wrote the volume"
    );
    assert_eq!(file_len(&vol), GIB);
}

#[tokio::test]
async fn a_failed_check_fails_clearly_and_leaves_the_file_as_it_was() {
    let dir = tempfile::tempdir().unwrap();
    let junk = dir.path().join("junk");
    std::fs::write(&junk, vec![0u8; 8192]).unwrap();
    let e = grow_volume(&LinuxHostTools, &junk, GIB, GROW_TIMEOUT)
        .await
        .unwrap_err();
    assert_eq!(e.kind(), DriverErrorKind::WorkspaceGrowFailed);
    assert!(e.message().starts_with(WORKSPACE_GROW_FAILED), "{e}");
    assert_eq!(file_len(&junk), 8192, "not extended");
}

/// A tool that hangs is bounded: with time paused the limit passes as soon as nothing else can run,
/// and the child is killed with the dropped call. The tool is `sleep` itself because a script written
/// by the test could not be run while another test's forked child still held it open for writing
/// (ETXTBSY).
#[tokio::test(start_paused = true)]
async fn a_grow_past_its_limit_fails_clearly() {
    let volume = Path::new("workspace.ext4");
    let step = async {
        run("sleep", &[OsStr::new("600")]).await.unwrap();
        Ok::<(), DriverError>(())
    };
    let bounded = bounded_grow(volume, GROW_TIMEOUT, step).await.unwrap_err();
    assert_eq!(bounded.kind(), DriverErrorKind::WorkspaceGrowFailed);
    assert!(
        bounded.message().contains("timed out after 240s"),
        "{bounded}"
    );
}

#[test]
fn only_an_ext_superblock_has_a_size() {
    let mut block = vec![0u8; SUPERBLOCK_READ];
    assert_eq!(parse_superblock(&block), None);
    block[MAGIC..MAGIC + 2].copy_from_slice(&EXT_MAGIC.to_le_bytes());
    block[BLOCKS_LO..BLOCKS_LO + 4].copy_from_slice(&1000u32.to_le_bytes());
    block[LOG_BLOCK_SIZE..LOG_BLOCK_SIZE + 4].copy_from_slice(&2u32.to_le_bytes());
    assert_eq!(parse_superblock(&block), Some(4_096_000));
}

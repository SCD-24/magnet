//! Tests of safe runs (scratch, overlay, upper walk, sweep) on a `FakeHost`: nothing is mounted.

use std::fs;
use std::os::fd::{AsFd, AsRawFd};
use std::path::Path;
use std::sync::Arc;

use super::super::exec_opts::{ExecMode, ExecOpts};
use super::super::scratch::is_key;
use super::super::session::{DesktopConfig, DesktopManager};
use super::super::session_tests::{strings, USER};
use super::{discarded_writes, is_whiteout, SafeRun, MAX_DISCARDED_PATHS};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::FakeHost;
use crate::sync::safe_fs;

const ID: &str = "01arz3ndektsv4rrffq69g5faw";
const UNIT: &str = "magnet-exec-01arz3ndektsv4rrffq69g5faw-1";

/// A manager whose home and run roots are temp dirs, with the agent's folder `proj`.
struct Fixture {
    host: Arc<FakeHost>,
    manager: DesktopManager,
    root: tempfile::TempDir,
}

impl Fixture {
    fn new(safe_scratch_max_bytes: u64) -> Self {
        let root = tempfile::tempdir().unwrap();
        let dir = |name: &str| root.path().join(name).to_str().unwrap().to_string();
        let cfg = DesktopConfig {
            home_root: dir("home"),
            run_root: dir("run"),
            safe_scratch_max_bytes,
            ..DesktopConfig::default()
        };
        let host = Arc::new(FakeHost::new());
        let manager = DesktopManager::with_probe(host.clone(), cfg, FakeProbe::ready_after(0));
        fs::create_dir_all(Path::new(&manager.home(USER)).join("proj")).unwrap();
        Self {
            host,
            manager,
            root,
        }
    }

    fn path(&self, rel: &str) -> String {
        self.root.path().join(rel).to_str().unwrap().to_string()
    }

    /// The agent's scratch folder, which also holds the layers.
    fn agent_dir(&self) -> String {
        self.path(&format!("home/.magnet-scratch/{ID}"))
    }

    /// The overlay of `proj`, mounted past the owner check (the temp dir is not an agent's).
    async fn mounted(&self) -> SafeRun {
        let home = self.manager.home(USER);
        let lower = safe_fs::open_read(Path::new(&home), "proj")
            .unwrap()
            .unwrap();
        let run = self.manager.mount_overlay(ID, "proj", UNIT, lower).await;
        run.unwrap()
    }
}

fn install(owner: &str, dir: &str) -> String {
    format!("install -d -m 0700 -o {owner} -g {owner} {dir}")
}

fn remove(path: &str) -> String {
    format!("rm -rf --one-file-system -- {path}")
}

/// Treats entries named `*.gone` as whiteouts: a real one needs `mknod` as root.
fn fake_whiteout(path: &Path, _meta: &fs::Metadata) -> bool {
    path.extension().is_some_and(|ext| ext == "gone")
}

#[tokio::test]
async fn the_layers_are_made_for_the_agent_before_the_mount_with_the_exact_options() {
    let f = Fixture::new(1000);
    let run = f.mounted().await;
    // In the root-owned agent folder, not in the leaf the agent can write.
    let layers = f.agent_dir();
    let hex = run.upper.strip_prefix(&format!("{layers}/upper-")).unwrap();
    assert!(is_key(hex), "{hex}");
    assert_eq!(run.work, format!("{layers}/work-{hex}"));
    let mount_point = f.path(&format!("run/safe/{UNIT}"));
    let options = format!(
        "lowerdir=/proc/{}/fd/{},upperdir={},workdir={},nosuid,nodev",
        std::process::id(),
        run.lower.as_fd().as_raw_fd(),
        run.upper,
        run.work
    );
    let expected = [
        install(USER, &run.upper),
        install(USER, &run.work),
        install("root", &f.path("run/safe")),
        install("root", &mount_point),
        format!("mount -t overlay overlay -o {options} {mount_point}"),
    ];
    assert_eq!(f.host.lines(), expected);
    let folder = format!("{}/proj", f.manager.home(USER));
    let mut props = vec![
        format!("BindPaths={mount_point}:{folder}"),
        format!("ReadWritePaths={folder}"),
    ];
    let tools = ".local/bin .local/lib .cargo/bin .rustup .nvm/versions go/bin".split(' ');
    let home = f.manager.home(USER);
    props.extend(tools.map(|tool| format!("BindReadOnlyPaths=-{home}/{tool}")));
    assert_eq!(run.props(), props);
}

#[tokio::test]
async fn a_failed_mount_removes_the_layers_and_the_mount_point() {
    let f = Fixture::new(1000);
    f.host.reply("mount -t overlay", 32, "");
    let home = f.manager.home(USER);
    let lower = safe_fs::open_read(Path::new(&home), "proj")
        .unwrap()
        .unwrap();
    let Err(err) = f.manager.mount_overlay(ID, "proj", UNIT, lower).await else {
        panic!("the mount failed");
    };
    assert!(
        matches!(err, DesktopError::CommandFailed { status: 32, .. }),
        "{err:?}"
    );
    let lines = f.host.lines();
    let upper = lines[0].rsplit(' ').next().unwrap();
    let work = lines[1].rsplit(' ').next().unwrap();
    let undo = [
        remove(upper),
        remove(work),
        format!("rmdir -- {}", f.path(&format!("run/safe/{UNIT}"))),
    ];
    assert_eq!(lines[5..], undo);
}

#[tokio::test]
async fn a_folder_name_that_would_break_the_mount_options_is_refused_before_the_host() {
    let f = Fixture::new(1000);
    for cwd in ["a b", "a\tb", "a\nb", "a\u{7}b", "a:b", "a,b", "a\\b"] {
        let Err(err) = f.manager.begin(ID, cwd, UNIT).await else {
            panic!("{cwd:?} was accepted");
        };
        assert!(
            matches!(err, DesktopError::InvalidArgument(_)),
            "{cwd:?} {err:?}"
        );
    }
    assert!(f.host.lines().is_empty(), "{:?}", f.host.lines());
}

#[tokio::test]
async fn a_folder_that_is_missing_a_file_a_symlink_or_another_uid_s_is_refused() {
    let f = Fixture::new(1000);
    let home = f.manager.home(USER);
    fs::write(format!("{home}/file"), "x").unwrap();
    std::os::unix::fs::symlink(format!("{home}/proj"), format!("{home}/link")).unwrap();
    // The home's owner as the host reports it: an agent uid, which the temp dir's owner is not.
    f.host.reply("stat -c %u", 0, "20001\n");
    for (cwd, why) in [
        ("none", "does not exist"),
        ("file", "is not a directory"),
        ("link", "cannot be opened"),
        ("link/sub", "cannot be opened"),
        ("proj", "is not owned by the agent"),
    ] {
        let Err(err) = f.manager.begin(ID, cwd, UNIT).await else {
            panic!("{cwd} was accepted");
        };
        let DesktopError::Policy(message) = &err else {
            panic!("{cwd}: {err:?}");
        };
        assert!(message.contains(why), "{cwd}: {message}");
    }
    assert_eq!(f.host.lines(), [format!("stat -c %u {home}")]);
}

#[tokio::test]
async fn finish_unmounts_lists_the_upper_layer_and_leaves_nothing_behind() {
    for plain_umount_fails in [false, true] {
        let f = Fixture::new(1000);
        let run = f.mounted().await;
        let (upper, work, mount_point) =
            (run.upper.clone(), run.work.clone(), run.mount_point.clone());
        fs::create_dir_all(format!("{upper}/src")).unwrap();
        fs::write(format!("{upper}/src/lib.rs"), "x").unwrap();
        fs::write(format!("{upper}/out.log"), "x").unwrap();
        let before = f.host.lines().len();
        if plain_umount_fails {
            f.host.reply(&format!("umount {mount_point}"), 32, "");
        }
        let discarded = run.finish(&f.manager).await;
        let expected = serde_json::json!({"paths": ["out.log", "src/lib.rs"], "truncated": false});
        assert_eq!(discarded, expected);
        let mut lines = vec![format!("umount {mount_point}")];
        if plain_umount_fails {
            lines.push(format!("umount -l {mount_point}"));
        }
        lines.extend([
            remove(&upper),
            remove(&work),
            format!("rmdir -- {mount_point}"),
        ]);
        assert_eq!(f.host.lines()[before..], lines);
    }
}

#[test]
fn the_walk_lists_files_links_empty_folders_and_whiteouts_without_following_links() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("secret"), "x").unwrap();
    let upper = dir.path();
    fs::create_dir_all(upper.join("a/deep")).unwrap();
    fs::create_dir_all(upper.join("empty")).unwrap();
    fs::write(upper.join("a/deep/new.txt"), "x").unwrap();
    fs::write(upper.join("a/old.gone"), "").unwrap();
    fs::write(upper.join("z.txt"), "x").unwrap();
    std::os::unix::fs::symlink(outside.path(), upper.join("link")).unwrap();
    let (paths, truncated) = discarded_writes(upper, fake_whiteout);
    let expected = [
        "a/deep/new.txt",
        "a/old.gone (deleted)",
        "empty",
        "link",
        "z.txt",
    ];
    assert_eq!(paths, expected);
    assert!(!truncated);
    // The real check: a whiteout is a character device with device number 0.
    for path in [Path::new("/dev/null"), &upper.join("z.txt")] {
        assert!(
            !is_whiteout(path, &fs::symlink_metadata(path).unwrap()),
            "{path:?}"
        );
    }
    assert_eq!(
        discarded_writes(&upper.join("none"), is_whiteout),
        (Vec::new(), false)
    );
}

#[test]
fn the_walk_stops_at_the_limit_and_says_when_more_existed() {
    for (count, truncated) in [
        (MAX_DISCARDED_PATHS, false),
        (MAX_DISCARDED_PATHS + 1, true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("d")).unwrap();
        for n in 0..count {
            fs::write(dir.path().join(format!("d/f{n:03}")), "").unwrap();
        }
        let (paths, was_truncated) = discarded_writes(dir.path(), is_whiteout);
        assert_eq!(paths.len(), MAX_DISCARDED_PATHS);
        assert_eq!(
            (paths[0].as_str(), paths[199].as_str()),
            ("d/f000", "d/f199")
        );
        assert_eq!(was_truncated, truncated, "{count}");
    }
}

#[tokio::test]
async fn the_sweep_unmounts_every_mount_point_and_removes_every_stale_layer() {
    let f = Fixture::new(1000);
    let leaf = f.agent_dir();
    let kept = [
        "home",
        "upper-short",
        "upper-0123456789ABCDEF",
        "other-0123456789abcdef",
    ];
    let stale = ["upper-0123456789abcdef", "work-0123456789abcdef"];
    for name in kept.iter().chain(&stale) {
        fs::create_dir_all(format!("{leaf}/{name}")).unwrap();
    }
    let safe = f.path("run/safe");
    for unit in ["u1", "u2"] {
        fs::create_dir_all(format!("{safe}/{unit}")).unwrap();
    }
    // u2 holds no mount any more: both unmounts fail and its directory is still removed.
    f.host.reply(&format!("umount {safe}/u2"), 32, "");
    f.host.reply(&format!("umount -l {safe}/u2"), 32, "");
    // A VM that never ran a safe run has nothing to sweep.
    Fixture::new(1000).manager.sweep_safe_runs().await;
    f.manager.sweep_safe_runs().await;
    let expected = strings(&[
        &format!("umount {safe}/u1"),
        &format!("rmdir -- {safe}/u1"),
        &format!("umount {safe}/u2"),
        &format!("umount -l {safe}/u2"),
        &format!("rmdir -- {safe}/u2"),
        &remove(&format!("{leaf}/{}", stale[0])),
        &remove(&format!("{leaf}/{}", stale[1])),
    ]);
    assert_eq!(f.host.lines(), expected);
}

#[tokio::test]
async fn a_safe_unit_runs_on_the_overlay_with_the_scratch_and_no_network() {
    let f = Fixture::new(1000);
    let leaf = f.manager.scratch_leaf(ID, "proj");
    for sub in "home tmp cache cargo-home target npm pip gocache gomod".split(' ') {
        fs::create_dir_all(format!("{leaf}/{sub}")).unwrap();
    }
    // What `exec` does for a safe run, past the owner check a temp dir cannot pass.
    let scratch = f.manager.prepare(ID, "proj").await.unwrap();
    let run = f.mounted().await;
    let props = run.props().into_iter().chain(scratch.props()).collect();
    let folder = format!("{}/proj", f.manager.home(USER));
    let opts = ExecOpts {
        working_dir: Some(folder.clone()),
        mode: ExecMode::Safe(props),
        unattended: false,
    };
    let cmd = f
        .manager
        .exec_unit_with(ID, UNIT, 3, "make test", 30, false, &opts);
    let overlay = format!("BindPaths={}:{folder}", run.mount_point);
    let wanted = [
        overlay,
        format!("BindPaths={leaf}"),
        format!("--working-directory={folder}"),
        "PrivateNetwork=yes".to_string(),
    ];
    for arg in wanted {
        assert!(cmd.args.contains(&arg), "missing {arg}\n{:?}", cmd.args);
    }
    let home_env = format!("Environment=HOME={leaf}/home ");
    assert!(
        cmd.args.iter().any(|a| a.starts_with(&home_env)),
        "{:?}",
        cmd.args
    );
    let lines = f.host.lines();
    let mounted = lines.iter().position(|l| l.starts_with("mount -t overlay"));
    assert!(mounted.is_some(), "{lines:?}");
}

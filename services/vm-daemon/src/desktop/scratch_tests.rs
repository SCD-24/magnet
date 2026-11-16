//! Tests of the safe-run scratch: its folders, made as the agent, and its size bound.

use std::fs;
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};

use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use super::super::session::{DesktopConfig, DesktopManager};
use super::super::session_tests::USER;
use super::{DU_TIMEOUT, SUBDIRS};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::{FakeHost, LimitedReply};

const ID: &str = "01arz3ndektsv4rrffq69g5faw";
const OLD_KEY: &str = "bbbbbbbbbbbbbbbb";
const NEW_KEY: &str = "aaaaaaaaaaaaaaaa";

/// A manager whose home root is a temp dir, with the leaf of `proj` and the folders `subs`
/// in it: the fake host makes nothing.
fn fixture(max: u64, subs: &[&str]) -> (Arc<FakeHost>, DesktopManager, tempfile::TempDir) {
    let root = tempfile::tempdir().unwrap();
    let cfg = DesktopConfig {
        home_root: root.path().to_str().unwrap().into(),
        safe_scratch_max_bytes: max,
        ..DesktopConfig::default()
    };
    let host = Arc::new(FakeHost::new());
    let manager = DesktopManager::with_probe(host.clone(), cfg, FakeProbe::ready_after(0));
    let leaf = manager.scratch_leaf(ID, "proj");
    fs::create_dir_all(&leaf).unwrap();
    for sub in subs {
        fs::create_dir(format!("{leaf}/{sub}")).unwrap();
    }
    (host, manager, root)
}

fn mkdir(dirs: &str) -> String {
    format!(
        "setpriv --reuid={USER} --regid={USER} --clear-groups --no-new-privs -- mkdir -p -m \
         700 -- {dirs}"
    )
}

fn remove(path: &str) -> String {
    format!("rm -rf --one-file-system -- {path}")
}

fn du_reply(status: i32, stdout: &str, hangs: bool) -> LimitedReply {
    LimitedReply {
        status,
        stdout: stdout.as_bytes().to_vec(),
        hangs,
        ..LimitedReply::default()
    }
}

#[tokio::test]
async fn prepare_measures_the_scratch_and_makes_the_folders_as_the_agent() {
    let (host, m, _root) = fixture(1000, &SUBDIRS);
    let scratch = m.prepare(ID, "proj").await.unwrap();
    let folder = format!("{}/proj", m.home(USER));
    let key = &hex::encode(Sha256::digest(folder.as_bytes()))[..16];
    let agent_dir = format!("{}/.magnet-scratch/{ID}", m.cfg.home_root);
    let leaf = format!("{agent_dir}/{key}");
    let root_dir = |dir: &str| format!("install -d -m 0711 -o root -g root {dir}");
    let subdirs = SUBDIRS.map(|sub| format!("{leaf}/{sub}")).join(" ");
    let expected = [
        root_dir(&format!("{}/.magnet-scratch", m.cfg.home_root)),
        root_dir(&agent_dir),
        format!("du -sx --block-size=1 {agent_dir}"),
        format!("install -d -m 0700 -o {USER} -g {USER} {leaf}"),
        mkdir(&subdirs),
    ];
    assert_eq!(host.lines(), expected);
    assert_eq!(host.limits()[0].timeout, DU_TIMEOUT);
    let home = m.home(USER);
    let env = format!(
        "Environment=HOME={leaf}/home TMPDIR={leaf}/tmp XDG_CACHE_HOME={leaf}/cache \
         CARGO_HOME={leaf}/cargo-home CARGO_TARGET_DIR={leaf}/target \
         npm_config_cache={leaf}/npm PIP_CACHE_DIR={leaf}/pip GOCACHE={leaf}/gocache \
         GOMODCACHE={leaf}/gomod RUSTUP_HOME={home}/.rustup"
    );
    let props = [
        format!("BindPaths={leaf}"),
        format!("ReadWritePaths={leaf}"),
        env,
    ];
    assert_eq!(scratch.props(), props);
}

#[tokio::test]
async fn a_symlink_planted_in_the_leaf_is_never_followed_by_root() {
    let (host, m, root) = fixture(1000, &SUBDIRS[1..]);
    let leaf = m.scratch_leaf(ID, "proj");
    let victim = root.path().join("victim");
    fs::create_dir(&victim).unwrap();
    fs::set_permissions(&victim, fs::Permissions::from_mode(0o755)).unwrap();
    std::os::unix::fs::symlink(&victim, format!("{leaf}/home")).unwrap();
    let Err(err) = m.prepare(ID, "proj").await else {
        panic!("the planted symlink was accepted");
    };
    let expected = "safe run scratch folder home is not the agent's directory";
    assert_eq!(err, DesktopError::Policy(expected.into()));
    let lines = host.lines();
    // The entry itself is removed and made once more, as the agent.
    let home = format!("{leaf}/home");
    assert_eq!(lines[lines.len() - 2..], [remove(&home), mkdir(&home)]);
    let inside = format!("{leaf}/");
    let as_root = |l: &&String| !l.starts_with("setpriv ") && !l.starts_with("rm -rf ");
    let touched: Vec<_> = lines
        .iter()
        .filter(as_root)
        .filter(|l| l.contains(&inside))
        .collect();
    assert!(touched.is_empty(), "root ran {touched:?}");
    assert_eq!(
        fs::metadata(&victim).unwrap().permissions().mode() & 0o777,
        0o755
    );
}

#[tokio::test]
async fn a_missing_folder_or_one_of_another_kind_is_remade_once_then_refused() {
    let (host, m, _root) = fixture(1000, &SUBDIRS[..8]);
    let leaf = m.scratch_leaf(ID, "proj");
    fs::write(format!("{leaf}/gomod"), "a file").unwrap();
    let err = m.prepare(ID, "proj").await.err();
    let expected = "safe run scratch folder gomod is not the agent's directory";
    assert_eq!(err, Some(DesktopError::Policy(expected.into())));
    let gomod = format!("{leaf}/gomod");
    let lines = host.lines();
    assert_eq!(lines[lines.len() - 2..], [remove(&gomod), mkdir(&gomod)]);
}

#[tokio::test]
async fn a_scratch_over_its_bound_loses_the_oldest_other_key_first_then_its_own_tmp() {
    let (host, m, _root) = fixture(100, &SUBDIRS);
    let agent_dir = m.scratch_agent_dir(ID);
    let leaf = m.scratch_leaf(ID, "proj");
    let now = SystemTime::now();
    // A running overlay's layer and a stray name are no keys, however old.
    let others = [
        (NEW_KEY, 10),
        (OLD_KEY, 500),
        ("upper-0123456789abcdef", 900),
        ("not-a-key", 900),
    ];
    for (name, age_s) in others {
        let dir = format!("{agent_dir}/{name}");
        fs::create_dir(&dir).unwrap();
        let modified = now - Duration::from_secs(age_s);
        fs::File::open(&dir)
            .unwrap()
            .set_modified(modified)
            .unwrap();
    }
    host.reply_limited("du -sx", du_reply(0, "101\tx\n", false));
    m.prepare(ID, "proj").await.unwrap();
    let lines = host.lines();
    let changes: Vec<&String> = lines.iter().filter(|l| !l.starts_with("du ")).collect();
    // `tmp` goes as one entry, never by a path below it, and the agent makes it again.
    let expected = [
        remove(&format!("{agent_dir}/{OLD_KEY}")),
        remove(&format!("{agent_dir}/{NEW_KEY}")),
        remove(&format!("{leaf}/tmp")),
        format!("install -d -m 0700 -o {USER} -g {USER} {leaf}"),
        mkdir(&SUBDIRS.map(|sub| format!("{leaf}/{sub}")).join(" ")),
    ];
    assert_eq!(changes[2..], expected.iter().collect::<Vec<_>>());
}

#[tokio::test]
async fn a_scratch_within_its_bound_or_of_unknown_size_loses_nothing() {
    let replies = [
        du_reply(0, "100\tx\n", false),
        du_reply(0, "", true),
        du_reply(0, "many\tx\n", false),
        du_reply(1, "101\tx\n", false),
    ];
    for reply in replies {
        let (host, m, _root) = fixture(100, &SUBDIRS);
        fs::create_dir(format!("{}/{OLD_KEY}", m.scratch_agent_dir(ID))).unwrap();
        host.reply_limited("du -sx", reply);
        m.prepare(ID, "proj").await.unwrap();
        let lines = host.lines();
        assert!(!lines.iter().any(|l| l.starts_with("rm ")), "{lines:?}");
    }
}

//! One test per verify unit: the address families it may open and the paths it may not read;
//! and the folders the units of two runs and two commits get.

use std::fs;
use std::os::unix::fs::symlink;
use std::time::{Duration, SystemTime};

use super::super::super::session::DesktopManager;
use super::super::caches::Places;
use super::super::script::script_unit;
use super::super::stage::{checkout_unit, fetch_unit, init_unit, restore_unit};
use super::super::tests::{check, fixture, request, with_setup, ID, RUN, SHA};
use super::super::units::{check_unit, setup_unit};
use super::super::units_tests::{places, props};
use crate::host::Cmd;
use crate::transport::Transport;

const LOCAL: &str = "RestrictAddressFamilies=AF_UNIX";
const HIDDEN: &str = "InaccessiblePaths=-/etc/magnet -/var/lib/magnet -/etc/shadow";

/// Asserts that `unit` opens exactly the `families` and hides the daemon's paths.
fn sandboxed(unit: &Cmd, families: &str) {
    let props = props(unit);
    let restricted: Vec<&String> = props
        .iter()
        .filter(|p| p.starts_with("RestrictAddressFamilies="))
        .collect();
    assert_eq!(restricted, [families], "{props:?}");
    assert_eq!(
        props.iter().filter(|p| *p == HIDDEN).count(),
        1,
        "{props:?}"
    );
    assert!(!unit.line().contains("AF_VSOCK"), "{}", unit.line());
}

#[test]
fn the_init_unit_is_local_and_hides_the_daemon() {
    sandboxed(&init_unit(RUN, &places()), LOCAL);
}

#[test]
fn the_fetch_unit_is_local_and_hides_the_daemon_from_its_capability() {
    let repo = format!("/home/agent-{ID}/proj");
    sandboxed(&fetch_unit(RUN, &places(), &repo, SHA), LOCAL);
}

#[test]
fn the_checkout_unit_is_local_and_hides_the_daemon() {
    sandboxed(&checkout_unit(RUN, &places(), SHA), LOCAL);
}

#[test]
fn the_restore_unit_is_local_and_writes_only_the_tree() {
    let p = places();
    let unit = restore_unit(RUN, &p, SHA, "lint");
    sandboxed(&unit, LOCAL);
    assert_eq!(
        unit.args[0],
        format!("--unit=magnet-verify-{RUN}-restore-lint")
    );
    let (stage, tree) = (p.stage(), p.tree());
    let own = [
        "PrivateNetwork=yes".to_string(),
        format!("BindReadOnlyPaths={stage}"),
        format!("BindPaths={tree}"),
        format!("ReadWritePaths={tree}"),
    ];
    let props = props(&unit);
    assert!(own.iter().all(|p| props.contains(p)), "{props:?}");
    let git = [format!("--git-dir={stage}"), format!("--work-tree={tree}")];
    let end = unit.args.iter().position(|a| a == "--").unwrap();
    let tail = ["git", &git[0], &git[1], "checkout", "-f", SHA, "--", "."];
    assert_eq!(unit.args[end + 1..], tail);
}

#[test]
fn the_script_unit_is_local_and_hides_the_daemon() {
    sandboxed(
        &script_unit(RUN, &places(), &check("lint", "make lint", 60)),
        LOCAL,
    );
}

#[test]
fn the_setup_unit_alone_may_open_ip_sockets_and_hides_the_daemon() {
    let setup = with_setup(0).setup.unwrap();
    let unit = setup_unit(RUN, &places(), &setup, &[]);
    sandboxed(&unit, "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6");
}

#[test]
fn the_check_unit_is_local_and_hides_the_daemon() {
    sandboxed(
        &check_unit(RUN, &places(), &check("setup", "make", 60)),
        LOCAL,
    );
}

#[test]
fn two_runs_have_their_own_home_and_tmp_and_two_commits_their_own_caches() {
    let env = |p: &Places| p.cache_env();
    let (one, two) = (
        places(),
        Places::new("/home", ID, "k1", SHA, "01bx5zzkbkactav9wevgemmv01"),
    );
    let var = |env: &str, name: &str| {
        let word = env
            .split(' ')
            .find(|w| w.starts_with(&format!("{name}=")))
            .unwrap();
        word.strip_prefix(&format!("{name}=")).unwrap().to_string()
    };
    for name in [
        "HOME",
        "TMPDIR",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
    ] {
        let name = if name == "HOME" {
            "Environment=HOME"
        } else {
            name
        };
        let (a, b) = (var(&env(&one), name), var(&env(&two), name));
        assert_ne!(a, b, "{name}");
        assert!(a.starts_with(&format!("{}/", one.run)), "{name}: {a}");
        assert!(b.starts_with(&format!("{}/", two.run)), "{name}: {b}");
    }
    let other = "fedcba9876543210fedcba9876543210fedcba98";
    let next = Places::new("/home", ID, "k1", other, RUN);
    for name in [
        "CARGO_TARGET_DIR",
        "GOCACHE",
        "CARGO_HOME",
        "PIP_CACHE_DIR",
        "GOMODCACHE",
    ] {
        assert!(
            var(&env(&one), name).contains(&format!("/c-{SHA}/")),
            "{name}"
        );
        assert!(
            var(&env(&next), name).contains(&format!("/c-{other}/")),
            "{name}"
        );
    }
    // Only the shared stores are the same for two commits of one cache key.
    for name in ["npm_config_cache", "npm_config_store_dir"] {
        assert_eq!(var(&env(&one), name), var(&env(&next), name), "{name}");
    }
}

#[tokio::test]
async fn a_run_start_removes_all_but_three_other_commit_folders() {
    let mut f = fixture(Transport::Vsock);
    f.manager.verify.owner = f.uid;
    let agent = format!("{}/.magnet-verify/{ID}", f.manager.cfg.home_root);
    let commit = |key: &str, n: u64| format!("{agent}/{key}/c-{n:040}");
    let now = SystemTime::now();
    for (n, key) in [(1, "k1"), (2, "k2"), (3, "k1"), (4, "k1"), (5, "k2")] {
        fs::create_dir_all(commit(key, n)).unwrap();
        let age = Duration::from_secs(100 - n * 10);
        fs::File::open(commit(key, n))
            .unwrap()
            .set_modified(now - age)
            .unwrap();
    }
    // The current commit is kept whatever its age; a symlink and a file are never listed.
    fs::create_dir_all(format!("{agent}/k1/c-{SHA}")).unwrap();
    fs::File::open(format!("{agent}/k1/c-{SHA}"))
        .unwrap()
        .set_modified(now - Duration::from_mins(15))
        .unwrap();
    symlink(commit("k1", 1), format!("{agent}/k1/c-link")).unwrap();
    fs::write(format!("{agent}/k1/c-file"), "x").unwrap();
    let spec = DesktopManager::verify_spec(request(0)).unwrap();
    let repo = f.manager.agent_repo(&spec, f.uid).unwrap();
    f.manager.enqueue(spec, repo, Vec::new());
    while f.manager.verify.shared.lock().active.is_some() {
        tokio::task::yield_now().await;
    }
    let rm = |path: String| format!("rm -rf --one-file-system -- {path}");
    let removed: Vec<String> = f
        .host
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("rm "))
        .collect();
    let run = format!("{agent}/runs/{RUN}");
    assert_eq!(removed, [rm(commit("k2", 2)), rm(commit("k1", 1)), rm(run)]);
}

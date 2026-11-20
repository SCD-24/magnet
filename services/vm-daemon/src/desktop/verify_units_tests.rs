//! Tests of what a verify run is made of: the validation of its request, the command lines of
//! its units and the wrapper script, which runs for real under `/bin/sh`; and of what a daemon
//! start clears.

use std::fs;
use std::os::unix::fs::symlink;
use std::process::Command;
use std::time::{Duration, Instant};

use guard_proto::vmdaemon::v1::{StartVerifyRequest, VerifyCommand};

use super::super::session::DesktopManager;
use super::super::session_tests::strings;
use super::caches::Places;
use super::stage::{checkout_unit, fetch_unit, init_unit};
use super::tests::{check, fixture, invalid, request, with_setup, ID, NO_LINES, RUN, SHA};
use super::units::{check_unit, setup_net_props, setup_unit, TAIL_WRAPPER};
use crate::error::DesktopError;
use crate::host::Cmd;
use crate::transport::Transport;

const UPLOAD_PACK: &str =
    "--upload-pack=git -c safe.directory=* -c uploadpack.allowAnySHA1InWant=true upload-pack";
/// The properties every verify unit starts with, before its `RuntimeMaxSec`.
const COMMON: &str = "NoNewPrivileges=yes|PrivateDevices=yes|ProtectSystem=strict|\
    ProtectKernelTunables=yes|ProtectControlGroups=yes|RestrictSUIDSGID=yes|UMask=0077|\
    PrivateTmp=yes|ProtectHome=tmpfs|RestrictAddressFamilies=AF_UNIX|\
    InaccessiblePaths=-/etc/magnet -/var/lib/magnet -/etc/shadow|\
    Environment=GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null";

/// What `StartVerify` answers to `request(0)` after `change`.
fn refused(change: impl FnOnce(&mut StartVerifyRequest)) -> DesktopError {
    let mut req = request(0);
    change(&mut req);
    DesktopManager::verify_spec(req).unwrap_err()
}

pub(super) fn places() -> Places {
    Places::new("/home", ID, "k1", SHA, RUN)
}

/// The values of the unit's `--property` flags, in order.
pub(super) fn props(cmd: &Cmd) -> Vec<String> {
    let flags = cmd.args.iter().zip(cmd.args.iter().skip(1));
    let end = cmd.args.iter().position(|a| a == "--").unwrap();
    let props = flags.take(end).filter(|(flag, _)| *flag == "--property");
    props.map(|(_, value)| value.clone()).collect()
}

/// What the unit executes: everything after `--`.
pub(super) fn argv(cmd: &Cmd) -> Vec<String> {
    let end = cmd.args.iter().position(|a| a == "--").unwrap();
    cmd.args[end + 1..].to_vec()
}

/// [`COMMON`] and the `RuntimeMaxSec` of a unit that may run `runtime_s` seconds; the setup
/// may open IP sockets.
fn common_props(runtime_s: u32) -> Vec<String> {
    let mut props: Vec<String> = COMMON.split('|').map(String::from).collect();
    props.push(format!("RuntimeMaxSec={runtime_s}"));
    props
}

/// [`common_props`] of the setup, whose families add IP.
fn setup_common_props(runtime_s: u32) -> Vec<String> {
    let ip = "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6";
    let swap = |p: String| {
        if p.starts_with("RestrictAddressFamilies=") {
            ip.into()
        } else {
            p
        }
    };
    common_props(runtime_s).into_iter().map(swap).collect()
}

#[test]
fn every_malformed_value_is_refused() {
    let long = |c: &str, n: usize| c.repeat(n);
    let err = refused(|r| r.agent_id = "x".into());
    assert_eq!(err, invalid("agent_id must be a ULID"));
    let err = refused(|r| r.run_id = "x".into());
    assert_eq!(err, invalid("run_id must be a ULID"));
    let paths = "proj|/proj|~/|~/a/../b|~/a b|~/a\tb|~/a\0b|~/a\\b|~/a:b|~/a,b|~/a%2e";
    for path in paths.split('|') {
        let err = refused(|r| r.repo_path = path.into());
        assert_eq!(err, invalid("malformed repo_path"), "{path:?}");
    }
    let shas = [long("a", 39), long("a", 41), long("A", 40), long("g", 40)];
    for sha in shas.into_iter().chain([String::new()]) {
        let err = refused(|r| r.commit_sha.clone_from(&sha));
        assert_eq!(err, invalid("malformed commit_sha"), "{sha}");
    }
    for key in [String::new(), "K".into(), "a-b".into(), long("a", 65)] {
        let err = refused(|r| r.cache_key.clone_from(&key));
        assert_eq!(err, invalid("malformed cache_key"), "{key}");
    }
    let commands = [(String::new(), 1), ("a\0".into(), 1), (long("a", 4097), 1)];
    let limits = [("a".to_string(), 0), ("a".to_string(), 7201)];
    for (command, timeout_s) in commands.into_iter().chain(limits) {
        let failing = check("a", &command, timeout_s);
        let setup = VerifyCommand {
            command,
            timeout_s,
            expected_script_sha256: String::new(),
        };
        let err = refused(|r| r.setup = Some(setup));
        assert_eq!(err, invalid("malformed setup"), "{timeout_s}");
        let err = refused(|r| r.checks[1] = failing);
        assert_eq!(err, invalid("malformed checks"), "{timeout_s}");
    }
    let ids = [String::new(), "-a".into(), "A".into(), "a.b".into()];
    for id in ids.into_iter().chain([long("a", 33), "lint".into()]) {
        let err = refused(|r| r.checks[1].id.clone_from(&id));
        assert_eq!(err, invalid("malformed checks"), "{id}");
    }
    for count in [0, 17] {
        let numbered = |i: i32| check(&format!("c{i}"), "true", 1);
        let checks = (0..count).map(numbered).collect();
        let err = refused(|r| r.checks = checks);
        assert_eq!(err, invalid("malformed checks"), "{count}");
    }
    let mut widest = with_setup(0);
    widest.commit_sha = long("0f", 32);
    widest.cache_key = long("a", 64);
    let longest = |i: i32| check(&format!("c_{i}-"), &long("é", 4096), 7200);
    widest.checks = (0..16).map(longest).collect();
    assert!(DesktopManager::verify_spec(widest).is_ok());
}

#[test]
fn the_tree_is_built_in_three_steps_and_only_the_fetch_has_a_capability() {
    let p = places();
    let run = format!("/home/.magnet-verify/{ID}/runs/{RUN}");
    let (stage, tree) = (format!("{run}/stage.git"), format!("{run}/tree"));
    let own = format!("PrivateNetwork=yes|BindPaths={run}|ReadWritePaths={run}");
    let own = own.split('|').map(String::from).collect();
    let tree_props = [common_props(125), own].concat();
    let init = init_unit(RUN, &p);
    let head = format!(
        "--unit=magnet-verify-{RUN}-init --slice=magnet_verify.slice --uid=magnet-verify \
         --gid=magnet-verify --collect --quiet --wait --pipe --property"
    );
    assert_eq!(init.program, "systemd-run");
    assert_eq!(init.args[..9].join(" "), head);
    assert_eq!(props(&init), tree_props);
    assert_eq!(argv(&init), strings(&["git", "init", "--bare", &stage]));

    let repo = format!("/home/agent-{ID}/proj");
    let fetch = fetch_unit(RUN, &p, &repo, SHA);
    let fetch_props = strings(&[
        &format!("BindReadOnlyPaths={repo}"),
        "AmbientCapabilities=CAP_DAC_READ_SEARCH",
        "CapabilityBoundingSet=CAP_DAC_READ_SEARCH",
    ]);
    assert_eq!(props(&fetch), [tree_props.clone(), fetch_props].concat());
    let url = format!("file://{repo}");
    let git = ["git", "-C", &stage, "-c", "safe.directory=*", "-c"];
    let hooks = [
        "core.hooksPath=/dev/null",
        "fetch",
        "--no-tags",
        "--depth=1",
    ];
    let fetch_argv = [&git[..], &hooks, &[UPLOAD_PACK, &url, SHA]].concat();
    assert_eq!(argv(&fetch), strings(&fetch_argv));

    let checkout = checkout_unit(RUN, &p, SHA);
    assert_eq!(props(&checkout), tree_props);
    let dirs = [format!("--git-dir={stage}"), format!("--work-tree={tree}")];
    let tail = ["checkout", "-f", SHA, "--", "."];
    let checkout_argv = [&["git", &dirs[0], &dirs[1]][..], &tail].concat();
    assert_eq!(argv(&checkout), strings(&checkout_argv));
}

#[test]
fn a_check_is_offline_with_read_only_deps_and_stores_and_the_setup_is_in_the_namespace() {
    let p = places();
    let key = format!("/home/.magnet-verify/{ID}/k1");
    let cache = format!("{key}/c-{SHA}");
    let (deps, build) = (format!("{cache}/deps"), format!("{cache}/build"));
    let (npm, pnpm) = (format!("{key}/store/npm"), format!("{key}/store/pnpm"));
    let (home, tmp, tree) = (
        format!("{}/home", p.run),
        format!("{}/tmp", p.run),
        p.tree(),
    );
    let env = format!(
        "Environment=HOME={home} XDG_CACHE_HOME={home}/.cache XDG_CONFIG_HOME={home}/.config \
         XDG_DATA_HOME={home}/.local/share XDG_STATE_HOME={home}/.local/state TMPDIR={tmp} \
         CARGO_HOME={deps}/cargo PIP_CACHE_DIR={deps}/pip GOMODCACHE={deps}/gomod \
         CARGO_TARGET_DIR={build}/target GOCACHE={build}/gocache \
         npm_config_cache={npm} npm_config_store_dir={pnpm}"
    );
    let unit = check_unit(RUN, &p, &check("test", "echo $HOME", 90));
    let name = format!("--unit=magnet-verify-{RUN}-check-test");
    let cwd = format!("--working-directory={tree}");
    assert_eq!((&unit.args[0], &unit.args[8]), (&name, &cwd));
    let writable = format!("{build} {home} {tmp} {tree}");
    let own = strings(&[
        "PrivateNetwork=yes",
        &format!("BindReadOnlyPaths={deps} {npm} {pnpm}"),
        &format!("BindPaths={writable}"),
        &format!("ReadWritePaths={writable}"),
        &env,
    ]);
    // The unit may outlive the command's 90 s by the daemon's 10 s and the backstop's 5 s.
    assert_eq!(props(&unit), [common_props(105), own].concat());
    // The command is one positional argument of the fixed script; systemd gets `$` doubled.
    let wrapper = TAIL_WRAPPER.replace('$', "$$");
    let run = ["/bin/sh", "-c", &wrapper, "verify", "echo $$HOME", "90"];
    assert_eq!(argv(&unit), strings(&run));
    assert!(!unit.line().contains("PATH="), "no PATH of its own");

    let (network, ca) = (
        strings(&["IPAddressDeny=any"]),
        strings(&["Environment=CA=1"]),
    );
    let net = setup_net_props("/run/netns/x", network, ca);
    let quiet = "Environment=npm_config_audit=false npm_config_fund=false";
    let first = ["NetworkNamespacePath=/run/netns/x", "IPAddressDeny=any"];
    assert_eq!(
        net,
        strings(&[&first[..], &["Environment=CA=1", quiet]].concat())
    );
    let setup = with_setup(0).setup.unwrap();
    let unit = setup_unit(RUN, &p, &setup, &net);
    assert_eq!(unit.args[0], format!("--unit=magnet-verify-{RUN}-setup"));
    let writable = format!("{deps} {build} {npm} {pnpm} {home} {tmp} {tree}");
    let binds = [
        format!("BindPaths={writable}"),
        format!("ReadWritePaths={writable}"),
    ];
    let own = [&binds[..], &[env]].concat();
    assert_eq!(props(&unit), [setup_common_props(315), net, own].concat());
    assert!(!unit.line().contains("/home/agent-"), "{}", unit.line());
}

/// Runs [`TAIL_WRAPPER`] on `script` with a limit of `limit_s` seconds, for real.
fn wrapped(script: &str, limit_s: &str) -> (Option<i32>, String) {
    let args = ["-c", TAIL_WRAPPER, "verify", script, limit_s];
    let out = Command::new("/bin/sh").args(args).output().unwrap();
    (out.status.code(), String::from_utf8(out.stdout).unwrap())
}

#[test]
fn the_wrapper_keeps_the_exit_status_and_the_last_200_lines() {
    let (code, output) = wrapped("seq 1 300; echo last >&2; exit 7", "60");
    let lines: Vec<&str> = output.lines().collect();
    assert_eq!(code, Some(7));
    assert_eq!((lines.len(), lines[0], lines[199]), (200, "102", "last"));
}

// The one test that waits: the script's own limit of 1 s has to pass, on the real clock.
#[test]
fn the_wrapper_ends_a_command_at_its_limit_and_still_prints_its_output() {
    let started = Instant::now();
    let (code, output) = wrapped("echo partial; sleep 30", "1");
    // What the daemon reports as timed out: the limit passed on its own clock.
    assert!(started.elapsed() >= Duration::from_secs(1));
    assert_eq!((code, output.as_str()), (Some(124), "partial\n"));
}

#[tokio::test]
async fn a_repository_that_is_not_the_agent_s_own_directory_is_refused() {
    let f = fixture(Transport::Vsock);
    let (home, me) = (&f.home, f.uid);
    fs::write(format!("{home}/file"), "x").unwrap();
    symlink(format!("{home}/proj"), format!("{home}/link")).unwrap();
    fs::create_dir_all(format!("{home}/proj/sub")).unwrap();
    let cases = [("none", me), ("file", me), ("link", me), ("link/sub", me)];
    for (rel, uid) in cases.into_iter().chain([("proj", me + 1)]) {
        let mut req = request(0);
        req.repo_path = format!("~/{rel}");
        let spec = DesktopManager::verify_spec(req).unwrap();
        let err = f.manager.agent_repo(&spec, uid).unwrap_err();
        let refused = invalid("the repository is not a directory of the agent");
        assert_eq!(err, refused, "{rel}");
    }
    assert_eq!(f.host.lines(), NO_LINES);
    // The uid the folder is checked against is the owner of the home, as the host reports it.
    f.host.reply("stat -c %u", 1, "");
    let spec = DesktopManager::verify_spec(request(0)).unwrap();
    let err = f.manager.start_verify(spec).await.unwrap_err();
    assert_eq!(err, invalid("the agent has no home"));
}

#[tokio::test]
async fn a_setup_on_the_tcp_transport_is_refused_before_the_host() {
    let f = fixture(Transport::Tcp);
    let started = crate::api_verify::start_verify(&f.manager, with_setup(0)).await;
    let err = started.unwrap_err();
    assert_eq!(err.code(), tonic::Code::FailedPrecondition);
    assert_eq!(err.message(), "verify_setup_needs_vsock");
    assert_eq!(f.host.lines(), NO_LINES);
}

#[tokio::test]
async fn a_daemon_start_stops_leftover_units_and_clears_what_a_dead_daemon_left() {
    let mut f = fixture(Transport::Vsock);
    let root = f.root.path().join("status");
    let name = |n: usize| format!("01bx5zzkbkactav9wevgem{n:04}");
    for n in 0..203 {
        fs::create_dir_all(root.join(name(n))).unwrap();
    }
    fs::create_dir_all(root.join("other")).unwrap();
    // Two run folders of one agent; a symlinked agent folder and a symlinked `runs` are skipped.
    let base = format!("{}/.magnet-verify", f.manager.cfg.home_root);
    for dir in [format!("{ID}/runs/a"), format!("{ID}/runs/b"), "x".into()] {
        fs::create_dir_all(format!("{base}/{dir}")).unwrap();
    }
    symlink(format!("{base}/{ID}"), format!("{base}/link")).unwrap();
    symlink(format!("{base}/{ID}/runs"), format!("{base}/x/runs")).unwrap();
    let stop = "systemctl stop magnet-verify-*.service".to_string();
    // Folders that are not the daemon's own (root's) are not listed at all.
    f.manager.verify.owner = f.uid + 1;
    f.manager.stop_leftover_verify_units().await;
    assert_eq!(f.host.lines(), std::slice::from_ref(&stop));

    f.manager.verify.owner = f.uid;
    f.manager.stop_leftover_verify_units().await;
    let rm = |run: &str| format!("rm -rf --one-file-system -- {base}/{ID}/runs/{run}");
    assert_eq!(f.host.lines()[1..], [stop, rm("a"), rm("b")]);
    let left = fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name());
    let mut left: Vec<String> = left.map(|n| n.into_string().unwrap()).collect();
    left.sort_unstable();
    assert_eq!(
        (left.len(), left[0].clone(), left[200].as_str()),
        (201, name(3), "other")
    );
}

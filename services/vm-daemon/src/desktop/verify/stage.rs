//! The units that build the clean tree of a verify run's commit, and the one that puts it back
//! before each check. git never runs as root: every step is a unit of the verify user.

use super::caches::Places;
use super::units::{unit, VERIFY_USER};
use crate::host::Cmd;

/// Time limit of each of the tree steps, in seconds.
pub(crate) const TREE_STEP_TIMEOUT_S: u64 = 120;
/// The one capability of the fetch step: the agent's files are made with umask 0077, so the
/// verify user reads them only with it.
const FETCH_CAPABILITY: &str = "CAP_DAC_READ_SEARCH";
/// The serving side of the fetch. The configuration must be given here: `-c` on the outer git
/// does not reach this child, which would refuse the agent's repository as dubiously owned.
const UPLOAD_PACK: &str =
    "--upload-pack=git -c safe.directory=* -c uploadpack.allowAnySHA1InWant=true upload-pack";
/// The index of the restore step: in the unit's private `/tmp`, so the bare repository stays
/// read-only and every tracked file is written again.
const RESTORE_INDEX_ENV: &str = "Environment=GIT_INDEX_FILE=/tmp/restore-index";
/// Keeps git, and the serving side of a fetch, from the replace refs of either repository.
const NO_REPLACE_ENV: &str = "Environment=GIT_NO_REPLACE_OBJECTS=1";
/// Time limit of the fetch of a facts stage, in seconds.
pub(crate) const FACTS_FETCH_TIMEOUT_S: u64 = 150;
/// Time limit of each query on a facts stage, in seconds.
pub(crate) const FACTS_QUERY_TIMEOUT_S: u64 = 60;
/// Most bytes a facts run folder may hold: the largest file a fetch may write (`LimitFSIZE`),
/// and the apparent size at which the stage is refused after each fetch.
pub(crate) const FACTS_STAGE_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// Keeps every fetched object in one pack, which [`FACTS_STAGE_MAX_BYTES`] bounds, never in
/// loose files that are each bounded on their own.
const ONE_PACK: &str = "fetch.unpackLimit=1";

/// What every tree step has: no network, and the run's folder as its only writable place.
pub(crate) fn tree_props(places: &Places) -> Vec<String> {
    vec![
        "PrivateNetwork=yes".to_string(),
        format!("BindPaths={}", places.run),
        format!("ReadWritePaths={}", places.run),
    ]
}

/// Step 1: an empty bare repository.
#[must_use]
pub(crate) fn init_unit(run: &str, places: &Places) -> Cmd {
    let argv = ["git", "init", "--bare", &places.stage()];
    unit(
        run,
        "init",
        TREE_STEP_TIMEOUT_S,
        None,
        tree_props(places),
        &argv,
    )
}

/// The properties of a fetch from the agent's repository `repo`: [`tree_props`], the repository
/// bound read-only and the one capability.
fn fetch_props(places: &Places, repo: &str) -> Vec<String> {
    let mut props = tree_props(places);
    props.extend([
        format!("BindReadOnlyPaths={repo}"),
        format!("AmbientCapabilities={FETCH_CAPABILITY}"),
        format!("CapabilityBoundingSet={FETCH_CAPABILITY}"),
    ]);
    props
}

/// The git invocation of a fetch into the bare repository from the URL `url`, hooks off and no
/// tags, before its depth and commits.
fn fetch_argv<'a>(stage: &'a str, url: &'a str) -> Vec<&'a str> {
    vec![
        "git",
        "-C",
        stage,
        "-c",
        "safe.directory=*",
        "-c",
        "core.hooksPath=/dev/null",
        "fetch",
        "--no-tags",
        UPLOAD_PACK,
        url,
    ]
}

/// Step 2: fetches `commit` from the agent's repository `repo` (absolute, checked by the
/// caller), bound read-only. The only step with a capability.
#[must_use]
pub(crate) fn fetch_unit(run: &str, places: &Places, repo: &str, commit: &str) -> Cmd {
    let props = fetch_props(places, repo);
    let (stage, url) = (places.stage(), format!("file://{repo}"));
    let mut argv = fetch_argv(&stage, &url);
    argv.insert(argv.len() - 2, "--depth=1");
    argv.push(commit);
    unit(run, "fetch", TREE_STEP_TIMEOUT_S, None, props, &argv)
}

/// The fetch of a facts stage, as the step `step`: like [`fetch_unit`], with the full history
/// of every one of `commits`, the replace refs of both repositories ignored, every object in one
/// pack and no file written past [`FACTS_STAGE_MAX_BYTES`].
#[must_use]
pub(crate) fn facts_fetch_unit(
    run: &str,
    places: &Places,
    step: &str,
    repo: &str,
    commits: &[&str],
) -> Cmd {
    let mut props = fetch_props(places, repo);
    props.push(NO_REPLACE_ENV.to_string());
    props.push(format!("LimitFSIZE={FACTS_STAGE_MAX_BYTES}"));
    let (stage, url) = (places.stage(), format!("file://{repo}"));
    let mut argv = fetch_argv(&stage, &url);
    argv.splice(1..1, ["-c", ONE_PACK]);
    argv.extend(commits);
    unit(run, step, FACTS_FETCH_TIMEOUT_S, None, props, &argv)
}

/// A query `argv` of the step `step` on a facts stage: no network, the bare repository
/// read-only, replace refs ignored.
#[must_use]
pub(crate) fn facts_query_unit(run: &str, places: &Places, step: &str, argv: &[&str]) -> Cmd {
    let props = vec![
        "PrivateNetwork=yes".to_string(),
        format!("BindReadOnlyPaths={}", places.stage()),
        NO_REPLACE_ENV.to_string(),
    ];
    unit(run, step, FACTS_QUERY_TIMEOUT_S, None, props, argv)
}

/// Makes the folders of a facts stage: the verify folder and the agent's (root's, `0711`), then
/// the bare repository (the verify user's, `0700`) in the run's folder.
#[must_use]
pub(crate) fn facts_dirs(places: &Places) -> [Cmd; 2] {
    let install = |mode: &str, owner: &str, dirs: &[&str]| {
        let head = ["-d", "-m", mode, "-o", owner, "-g", owner, "--"];
        Cmd::new("install", head.iter().chain(dirs).copied())
    };
    let stage = places.stage();
    [
        install("0711", "root", &[places.base.as_str(), &places.agent_dir]),
        install("0700", VERIFY_USER, &[stage.as_str()]),
    ]
}

/// The git invocation that checks `commit` out of the bare repository into the tree.
fn checkout_argv<'a>(git_dir: &'a str, work_tree: &'a str, commit: &'a str) -> [&'a str; 8] {
    [
        "git", git_dir, work_tree, "checkout", "-f", commit, "--", ".",
    ]
}

/// Step 3: checks `commit` out of the bare repository into the tree.
#[must_use]
pub(crate) fn checkout_unit(run: &str, places: &Places, commit: &str) -> Cmd {
    let git_dir = format!("--git-dir={}", places.stage());
    let work_tree = format!("--work-tree={}", places.tree());
    let argv = checkout_argv(&git_dir, &work_tree, commit);
    let props = tree_props(places);
    unit(run, "checkout", TREE_STEP_TIMEOUT_S, None, props, &argv)
}

/// Before the check `check_id`: writes every tracked file of `commit` into the tree again, as
/// the checkout did, so what the setup or an earlier check changed is undone. No network; the
/// tree is writable and the bare repository read-only.
#[must_use]
pub(crate) fn restore_unit(run: &str, places: &Places, commit: &str, check_id: &str) -> Cmd {
    let (stage, tree) = (places.stage(), places.tree());
    let git_dir = format!("--git-dir={stage}");
    let work_tree = format!("--work-tree={tree}");
    let argv = checkout_argv(&git_dir, &work_tree, commit);
    let props = vec![
        "PrivateNetwork=yes".to_string(),
        format!("BindReadOnlyPaths={stage}"),
        format!("BindPaths={tree}"),
        format!("ReadWritePaths={tree}"),
        RESTORE_INDEX_ENV.to_string(),
    ];
    let step = format!("restore-{check_id}");
    unit(run, &step, TREE_STEP_TIMEOUT_S, None, props, &argv)
}

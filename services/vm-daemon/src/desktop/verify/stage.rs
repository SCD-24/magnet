use super::caches::Places;
use super::units::{unit, VERIFY_USER};
use crate::host::Cmd;

pub(crate) const TREE_STEP_TIMEOUT_S: u64 = 120;
const FETCH_CAPABILITY: &str = "CAP_DAC_READ_SEARCH";
const UPLOAD_PACK: &str =
    "--upload-pack=git -c safe.directory=* -c uploadpack.allowAnySHA1InWant=true upload-pack";
const RESTORE_INDEX_ENV: &str = "Environment=GIT_INDEX_FILE=/tmp/restore-index";
const NO_REPLACE_ENV: &str = "Environment=GIT_NO_REPLACE_OBJECTS=1";
pub(crate) const FACTS_FETCH_TIMEOUT_S: u64 = 150;
pub(crate) const FACTS_QUERY_TIMEOUT_S: u64 = 60;
pub(crate) const FACTS_STAGE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const ONE_PACK: &str = "fetch.unpackLimit=1";

pub(crate) fn tree_props(places: &Places) -> Vec<String> {
    vec![
        "PrivateNetwork=yes".to_string(),
        format!("BindPaths={}", places.run),
        format!("ReadWritePaths={}", places.run),
    ]
}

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

fn fetch_props(places: &Places, repo: &str) -> Vec<String> {
    let mut props = tree_props(places);
    props.extend([
        format!("BindReadOnlyPaths={repo}"),
        format!("AmbientCapabilities={FETCH_CAPABILITY}"),
        format!("CapabilityBoundingSet={FETCH_CAPABILITY}"),
    ]);
    props
}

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

#[must_use]
pub(crate) fn fetch_unit(run: &str, places: &Places, repo: &str, commit: &str) -> Cmd {
    let props = fetch_props(places, repo);
    let (stage, url) = (places.stage(), format!("file://{repo}"));
    let mut argv = fetch_argv(&stage, &url);
    argv.insert(argv.len() - 2, "--depth=1");
    argv.push(commit);
    unit(run, "fetch", TREE_STEP_TIMEOUT_S, None, props, &argv)
}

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

#[must_use]
pub(crate) fn facts_query_unit(run: &str, places: &Places, step: &str, argv: &[&str]) -> Cmd {
    let props = vec![
        "PrivateNetwork=yes".to_string(),
        format!("BindReadOnlyPaths={}", places.stage()),
        NO_REPLACE_ENV.to_string(),
    ];
    unit(run, step, FACTS_QUERY_TIMEOUT_S, None, props, argv)
}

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

fn checkout_argv<'a>(git_dir: &'a str, work_tree: &'a str, commit: &'a str) -> [&'a str; 8] {
    [
        "git", git_dir, work_tree, "checkout", "-f", commit, "--", ".",
    ]
}

#[must_use]
pub(crate) fn checkout_unit(run: &str, places: &Places, commit: &str) -> Cmd {
    let git_dir = format!("--git-dir={}", places.stage());
    let work_tree = format!("--work-tree={}", places.tree());
    let argv = checkout_argv(&git_dir, &work_tree, commit);
    let props = tree_props(places);
    unit(run, "checkout", TREE_STEP_TIMEOUT_S, None, props, &argv)
}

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

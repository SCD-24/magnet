//! `devflow script -- <command>`: the resolved script of a check command, on temp
//! folders that are not git repositories. Build-tool words appear here as data.

use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const TEXT_MAX: usize = 16_384;

/// A temp folder (no git) and a separate HOME.
fn fixture() -> (TempDir, TempDir) {
    (TempDir::new().expect("root"), TempDir::new().expect("home"))
}

fn write(dir: &Path, name: &str, body: &str) {
    fs::write(dir.join(name), body).expect("write");
}

/// Runs `devflow --repo <root> <flags> script -- <command>`; returns code and stdout.
fn script(root: &Path, home: &Path, flags: &[&str], command: &str) -> (i32, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_devflow"))
        .arg("--repo")
        .arg(root)
        .args(flags)
        .args(["script", "--"])
        .args(command.split(' '))
        .env("HOME", home)
        .output()
        .expect("devflow runs");
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    (out.status.code().expect("exit code"), text)
}

/// The `data` object of a `--json` run.
fn data(root: &Path, home: &Path, command: &str) -> Value {
    let (code, text) = script(root, home, &["--json"], command);
    assert_eq!(code, 0, "{command}: {text}");
    let all: Value = serde_json::from_str(&text).expect("json");
    all["data"].clone()
}

fn package(root: &Path, scripts: &str) {
    write(root, "package.json", &format!("{{\"scripts\": {scripts}}}"));
}

#[test]
fn package_runner_resolves_the_script_text() {
    let (root, home) = fixture();
    package(root.path(), r#"{"test": "vitest run", "lint": "eslint ."}"#);
    for command in ["npm test", "npm run test", "pnpm run test", "bun run test"] {
        let d = data(root.path(), home.path(), command);
        assert_eq!(
            (d["kind"].as_str(), d["name"].as_str()),
            (Some("package-script"), Some("test"))
        );
        assert_eq!(d["text"], "vitest run", "{command}");
    }
    let (_, text) = script(root.path(), home.path(), &[], "npm test");
    assert!(text.contains("package-script test") && text.contains("vitest run"));
}

/// Asserts a `--json` run exits 1 with head `script unresolved` and no data text.
fn refused(root: &Path, home: &Path, command: &str) {
    let (code, text) = script(root, home, &["--json"], command);
    assert_eq!(code, 1, "{command}: {text}");
    let all: Value = serde_json::from_str(&text).expect("json");
    assert!(text.contains("script unresolved"), "{command}: {text}");
    assert!(all["data"].get("text").is_none(), "{command}: {text}");
}

#[test]
fn a_known_runner_without_a_resolvable_script_is_refused() {
    let (root, home) = fixture();
    for command in ["npm test", "make test", "make", "just test"] {
        refused(root.path(), home.path(), command);
    }
    write(root.path(), ".justfile", "test:\n    echo hidden\n");
    refused(root.path(), home.path(), "just test");
    write(root.path(), "Makefile", "all:\n\techo all\n");
    refused(root.path(), home.path(), "make test");
    package(root.path(), r#"{"test": "vitest run"}"#);
    for command in [
        "npm run missing",
        "yarn run missing",
        "npm missing",
        "pnpm tst2",
        "yarn workspace x test",
    ] {
        refused(root.path(), home.path(), command);
    }
}

#[test]
fn a_package_script_named_like_a_builtin_is_bound() {
    let (root, home) = fixture();
    package(root.path(), r#"{"test": "t"}"#);
    let none = ("none".to_string(), String::new());
    assert_eq!(kind_text(root.path(), home.path(), "npm install"), none);
    let empty = hex::encode(Sha256::digest(b""));
    let d = data(root.path(), home.path(), "npm install");
    assert_eq!(
        (d["sha256"].as_str(), d["bound"].as_bool()),
        (Some(&empty[..]), Some(false))
    );
    package(root.path(), r#"{"setup": "a", "install": "i", "env": "e"}"#);
    let d = data(root.path(), home.path(), "yarn run setup");
    assert_eq!(
        (d["kind"].as_str(), d["name"].as_str(), d["text"].as_str()),
        (Some("package-script"), Some("setup"), Some("a"))
    );
    package(root.path(), r#"{"setup": "changed"}"#);
    assert_ne!(
        data(root.path(), home.path(), "yarn run setup")["sha256"],
        d["sha256"]
    );
    package(root.path(), r#"{"setup": "a", "install": "i", "env": "e"}"#);
    for (command, text) in [
        ("npm install", "i"),
        ("bun run env", "e"),
        ("pnpm run setup", "a"),
    ] {
        let (kind, got) = kind_text(root.path(), home.path(), command);
        assert_eq!((kind.as_str(), got.as_str()), ("package-script", text));
    }
    package(root.path(), r#"{"preinstall": "p", "install": "i"}"#);
    let text = kind_text(root.path(), home.path(), "npm install").1;
    assert_eq!(text, "# preinstall\np\n# install\ni");
    assert_eq!(kind_text(root.path(), home.path(), "pnpm install").1, text);
    assert_eq!(
        kind_text(root.path(), home.path(), "npm run install").1,
        text
    );
}

#[test]
fn make_just_and_file_resolve() {
    let (root, home) = fixture();
    write(
        root.path(),
        "Makefile",
        "all:\n\techo all\ncheck: all\n\tcargo test\n\techo done\n",
    );
    write(
        root.path(),
        "justfile",
        "VAR := 1\nbuild x=\"a\":\n    echo build\n",
    );
    write(root.path(), "run.sh", "echo from file\n");
    let d = data(root.path(), home.path(), "make check");
    assert_eq!(
        (d["kind"].as_str(), d["text"].as_str()),
        (Some("make"), Some("cargo test\necho done"))
    );
    assert_eq!(data(root.path(), home.path(), "make")["text"], "echo all");
    let d = data(root.path(), home.path(), "just build");
    assert_eq!(
        (d["kind"].as_str(), d["text"].as_str()),
        (Some("just"), Some("echo build"))
    );
    for command in ["./run.sh", "bash run.sh"] {
        let d = data(root.path(), home.path(), command);
        assert_eq!(
            (d["kind"].as_str(), d["text"].as_str()),
            (Some("file"), Some("echo from file\n")),
            "{command}"
        );
    }
}

#[cfg(unix)]
#[test]
fn a_symlinked_script_is_refused() {
    let (root, home) = fixture();
    write(root.path(), "real.sh", "echo real\n");
    std::os::unix::fs::symlink(root.path().join("real.sh"), root.path().join("link.sh"))
        .expect("link");
    for command in ["./link.sh", "bash link.sh", "../real.sh"] {
        refused(root.path(), home.path(), command);
    }
}

#[test]
fn a_missing_script_file_is_refused_until_it_exists() {
    let (root, home) = fixture();
    fs::create_dir(root.path().join("scripts")).expect("dir");
    for command in [
        "./check.sh",
        "bash scripts/ci.sh",
        "node scripts",
        "sh ci.sh",
    ] {
        refused(root.path(), home.path(), command);
    }
    write(root.path(), "check.sh", "echo check\n");
    let d = data(root.path(), home.path(), "./check.sh");
    assert_eq!(
        (d["kind"].as_str(), d["text"].as_str()),
        (Some("file"), Some("echo check\n"))
    );
    refused(root.path(), home.path(), "check.sh");
}

#[test]
fn sha256_matches_the_text_and_keys_are_complete() {
    let (root, home) = fixture();
    package(root.path(), r#"{"test": "vitest run"}"#);
    let d = data(root.path(), home.path(), "pnpm test");
    let keys: Vec<_> = d.as_object().expect("object").keys().cloned().collect();
    assert_eq!(keys, ["bound", "kind", "name", "sha256", "text"]);
    assert_eq!(d["sha256"], hex::encode(Sha256::digest(b"vitest run")));
}

#[test]
fn pre_and_post_scripts_belong_to_every_runner() {
    let (root, home) = fixture();
    package(
        root.path(),
        r#"{"pretest": "a", "test": "b", "posttest": "c"}"#,
    );
    for command in ["npm test", "yarn test", "bun run test", "pnpm test"] {
        let text = data(root.path(), home.path(), command)["text"].clone();
        assert_eq!(text, "# pretest\na\n# test\nb\n# posttest\nc", "{command}");
    }
    let before = data(root.path(), home.path(), "npm test")["sha256"].clone();
    package(
        root.path(),
        r#"{"pretest": "changed", "test": "b", "posttest": "c"}"#,
    );
    assert_ne!(data(root.path(), home.path(), "npm test")["sha256"], before);
}

#[test]
fn oversize_text_exits_one_and_machine_returns_it_whole() {
    let (root, home) = fixture();
    write(root.path(), "big.sh", &"x\n".repeat(10 * 1024));
    let (code, text) = script(root.path(), home.path(), &[], "./big.sh");
    assert_eq!(code, 1, "{text}");
    assert!(text.contains("script too large or not text"));
    let exact = "0123456789abcde\n".repeat(TEXT_MAX / 16);
    assert_eq!(exact.len(), TEXT_MAX);
    write(root.path(), "exact.sh", &exact);
    let (code, text) = script(root.path(), home.path(), &["--json"], "./exact.sh");
    assert_eq!(code, 0);
    assert!(
        text.contains("overBudget"),
        "json should be over budget: {}",
        text.len()
    );
    let (code, text) = script(root.path(), home.path(), &["--machine"], "./exact.sh");
    assert_eq!(code, 0);
    let all: Value = serde_json::from_str(&text).expect("json");
    assert_eq!(all["data"]["text"], exact.as_str());
    assert_eq!(all["exit"], 0);
    assert!(all.get("items").is_none() && all.get("fullOutput").is_none());
}

#[test]
fn machine_is_only_for_script_changes_and_secrets() {
    let (root, home) = fixture();
    let out = Command::new(env!("CARGO_BIN_EXE_devflow"))
        .args(["--machine", "map"])
        .current_dir(root.path())
        .env("HOME", home.path())
        .output()
        .expect("devflow runs");
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn empty_and_overlong_commands_are_usage_errors() {
    let (root, home) = fixture();
    assert_eq!(script(root.path(), home.path(), &[], "").0, 2);
    let at_cap = format!("cargo {}", "a".repeat(994));
    assert_eq!(at_cap.len(), 1000);
    assert_eq!(script(root.path(), home.path(), &[], &at_cap).0, 0);
    let over = format!("{at_cap}a");
    assert_eq!(script(root.path(), home.path(), &[], &over).0, 2);
}

/// Resolved `(kind, text)` of a command.
fn kind_text(root: &Path, home: &Path, command: &str) -> (String, String) {
    let d = data(root, home, command);
    (
        d["kind"].as_str().unwrap_or_default().to_string(),
        d["text"].as_str().unwrap_or_default().to_string(),
    )
}

#[test]
fn make_reads_files_in_the_order_the_tool_does() {
    let (root, home) = fixture();
    write(root.path(), "Makefile", "test:\n\techo upper\n");
    assert_eq!(
        kind_text(root.path(), home.path(), "make test").1,
        "echo upper"
    );
    write(root.path(), "makefile", "test:\n\techo lower\n");
    assert_eq!(
        kind_text(root.path(), home.path(), "make test").1,
        "echo lower"
    );
    write(root.path(), "GNUmakefile", "test:\n\techo gnu\n");
    assert_eq!(
        kind_text(root.path(), home.path(), "make test").1,
        "echo gnu"
    );
}

#[cfg(unix)]
#[test]
fn a_symlinked_first_make_file_is_refused() {
    let (root, home) = fixture();
    write(root.path(), "Makefile", "test:\n\techo upper\n");
    write(root.path(), "other.mk", "test:\n\techo other\n");
    std::os::unix::fs::symlink(
        root.path().join("other.mk"),
        root.path().join("GNUmakefile"),
    )
    .expect("link");
    refused(root.path(), home.path(), "make test");
}

#[test]
fn two_just_files_are_ambiguous_and_one_is_used() {
    let (root, home) = fixture();
    write(root.path(), "Justfile", "build:\n    echo one\n");
    assert_eq!(
        kind_text(root.path(), home.path(), "just build").1,
        "echo one"
    );
    write(root.path(), "justfile", "build:\n    echo two\n");
    refused(root.path(), home.path(), "just build");
}

#[test]
fn npm_and_pnpm_alias_t_and_tst_to_test_but_yarn_and_bun_do_not() {
    let (root, home) = fixture();
    package(
        root.path(),
        r#"{"pretest": "a", "test": "b", "posttest": "c"}"#,
    );
    for command in ["npm t", "npm tst", "pnpm t", "pnpm tst"] {
        let d = data(root.path(), home.path(), command);
        assert_eq!(d["name"], "test", "{command}");
        assert_eq!(d["text"], "# pretest\na\n# test\nb\n# posttest\nc");
    }
    package(root.path(), r#"{"t": "x", "test": "b"}"#);
    assert_eq!(kind_text(root.path(), home.path(), "yarn run t").1, "x");
    for command in ["yarn t", "bun t"] {
        refused(root.path(), home.path(), command);
    }
    package(root.path(), r#"{"test": "b"}"#);
    for command in ["yarn t", "npm run t", "pnpm run t"] {
        refused(root.path(), home.path(), command);
    }
    package(root.path(), r#"{"lint": "b"}"#);
    refused(root.path(), home.path(), "pnpm t");
}

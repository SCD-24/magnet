//! `devflow script -- <command>`: which first words are bound, unbound or refused,
//! on temp folders that are not git repositories. Tool words appear here as data.

use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::{json, Value};
use tempfile::TempDir;

const ENV: &str = "env_assignment: put the command in a script file the check names";
const OPTION: &str = "option_or_assignment: put the command in a script file the check names";
const UNKNOWN: &str = "unknown_command: put the command in a script file the check names, \
or use a known runner";

/// Runs `devflow --repo <root> <flags> script -- <command>`; returns code and stdout.
fn run(root: &Path, home: &Path, flags: &[&str], command: &str) -> (i32, String) {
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

/// The exit code and parsed output of a `--json` run.
fn json_run(root: &Path, home: &Path, command: &str) -> (i32, Value) {
    let (code, text) = run(root, home, &["--json"], command);
    let all = serde_json::from_str(&text).unwrap_or_else(|_| panic!("json: {text}"));
    (code, all)
}

/// A repo with a package.json, a Makefile, a justfile and script files.
fn fixture() -> (TempDir, TempDir) {
    let (root, home) = (TempDir::new().expect("root"), TempDir::new().expect("home"));
    let files = [
        (
            "package.json",
            r#"{"scripts": {"test": "vitest run", "setup": "a", "start": "s", "stop": "p", "restart": "r", "audit": "x", "config": "x", "version": "x", "link": "x", "upgrade": "x", "rum": "x", "foo": ""}}"#,
        ),
        ("Makefile", "test:\n\tcargo test\n"),
        ("justfile", "test:\n    cargo test\n"),
        ("check.sh", "echo check\n"),
        ("check.py", "print('check')\n"),
        ("evil.sh", "echo evil\n"),
        ("evil.js", "evil()\n"),
        ("evil.py", "evil()\n"),
        ("empty.sh", ""),
    ];
    for (name, body) in files {
        fs::write(root.path().join(name), body).expect("write");
    }
    fs::create_dir(root.path().join("scripts")).expect("dir");
    fs::write(root.path().join("scripts/check.sh"), "echo ci\n").expect("ci");
    (root, home)
}

/// Asserts every command exits 1 with this head and no data.
fn all_refused(commands: &[&str], head: &Value) {
    let (root, home) = fixture();
    for command in commands {
        let (code, all) = json_run(root.path(), home.path(), command);
        assert_eq!(code, 1, "{command}: {all}");
        assert_eq!(&all["head"], head, "{command}");
        assert!(all["data"].get("text").is_none(), "{command}: {all}");
    }
}

/// Asserts the command is bound to this kind and text.
fn bound(root: &Path, home: &Path, command: &str, kind: &str, text: &str) {
    let (code, all) = json_run(root, home, command);
    assert_eq!(code, 0, "{command}: {all}");
    let d = &all["data"];
    assert_eq!(
        (d["bound"].as_bool(), d["kind"].as_str(), d["text"].as_str()),
        (Some(true), Some(kind), Some(text)),
        "{command}"
    );
}

#[test]
fn env_assignments_before_the_command_are_refused() {
    all_refused(
        &[
            "PATH=./bin npm test",
            "'FOO=bar' npm test",
            "NODE_OPTIONS=--require=./evil.js npm test",
            "FOO=1 npm test",
            "FOO=1 env ./evil.sh",
            "FOO='a b' env ./evil.sh",
        ],
        &json!(["script unresolved", ENV]),
    );
}

#[test]
fn runner_options_and_assignments_are_refused() {
    all_refused(
        &[
            "npm test --prefix sub",
            "npm test --script-shape ./evil.sh",
            "npm test -- --watch",
            "npm test FOO=1",
            "make --file=evil.mk",
            "make SHELL=./evil.sh test",
            "make -C sub test",
            "just --justfile x test",
            "pnpm --filter x test",
            "pnpm -F x test",
            "pnpm -r test",
            "pnpm -w test",
            "npm -w pkg test",
            "npm --version",
            "yarn run test --x",
        ],
        &json!(["script unresolved", OPTION]),
    );
}

#[test]
fn unknown_first_words_and_runner_commands_are_refused() {
    let words = [
        "env",
        "time",
        "timeout",
        "eval",
        "source",
        ".",
        "find",
        "xargs",
        "exec",
        "sudo",
        "nohup",
        "npx",
        "setarch",
        "builtin",
        "echo",
        "'env'",
        "e'n'v",
        "/usr/bin/env",
        "/bin/ls",
        "/tmp/evil.sh",
        "/bin/bash",
        "/usr/bin/bash",
        "/tmp/evilbin/bash",
        "/usr/bin/python3",
    ];
    let commands: Vec<String> = words.iter().map(|w| format!("{w} ./evil.sh")).collect();
    let mut all: Vec<&str> = commands.iter().map(String::as_str).collect();
    all.extend([
        "timeout 5 ./evil.sh",
        "setarch x86_64 ./evil.sh",
        "/usr/bin/env true",
        "npx ./evil.js",
        "check.sh",
        "/usr/bin/bash evil.sh",
        "/usr/bin/python3 evil.py",
    ]);
    all_refused(&all, &json!(["script unresolved", UNKNOWN]));
}

#[test]
fn an_interpreter_takes_exactly_one_script_file() {
    all_refused(
        &[
            "bash -c ./evil.sh",
            "python3 -c 'import evil'",
            "python3 -Bm evil",
            "python3 -m pytest",
            "node --require ./a.js main.js",
            "node --run test",
            "node -e evil",
            "bash -o pipefail check.sh",
            "bash check.sh extra",
            "bash check.sh --",
            "bash",
            "python3 missing.py",
            "bash /tmp/evil.sh",
            "./bin/bash check.sh",
            "./bin/bash evil.sh",
            "bin/python3 evil.py",
            "./python3.12 evil.py",
            "./node evil.js",
            "./nodejs evil.js",
            "./sh evil.sh",
        ],
        &json!(["script unresolved"]),
    );
    let (root, home) = fixture();
    let file = |command, text| bound(root.path(), home.path(), command, "file", text);
    for command in [
        "bash check.sh",
        "dash check.sh",
        "zsh check.sh",
        "sh ./check.sh",
    ] {
        file(command, "echo check\n");
    }
    for command in ["python3 check.py", "python check.py"] {
        file(command, "print('check')\n");
    }
    for command in ["python3.12 evil.py", "python2.7 evil.py"] {
        file(command, "evil()\n");
    }
    for command in ["node evil.js", "nodejs evil.js"] {
        file(command, "evil()\n");
    }
}

#[test]
fn a_relative_path_binds_its_file_with_plain_words_only() {
    let (root, home) = fixture();
    let file = |command, text| bound(root.path(), home.path(), command, "file", text);
    file("./check.sh", "echo check\n");
    file("./check.sh fast x", "echo check\n");
    file("scripts/check.sh", "echo ci\n");
    all_refused(
        &["./evil.sh -c x", "./check.sh --fast", "scripts/check.sh -"],
        &json!(["script unresolved", OPTION]),
    );
}

#[test]
fn an_empty_script_is_refused() {
    all_refused(
        &["bash empty.sh", "./empty.sh", "npm run foo", "yarn run foo"],
        &json!(["script unresolved", "empty script"]),
    );
}

#[test]
fn runners_bind_their_script_target_or_recipe() {
    let (root, home) = fixture();
    let script = |command, text| bound(root.path(), home.path(), command, "package-script", text);
    for command in [
        "npm test",
        "npm t",
        "pnpm test",
        "yarn test",
        "bun run test",
    ] {
        script(command, "vitest run");
    }
    script("yarn run setup", "a");
    for command in ["npm start", "pnpm start", "yarn start", "bun start"] {
        script(command, "s");
    }
    script("npm stop", "p");
    script("npm run restart", "r");
    script("npm test a b", "vitest run");
    bound(root.path(), home.path(), "make test", "make", "cargo test");
    bound(root.path(), home.path(), "just test", "just", "cargo test");
}

#[test]
fn runner_words_other_than_test_and_start_need_a_run_word() {
    all_refused(
        &[
            "npm audit",
            "npm audit x",
            "npm config",
            "npm version",
            "npm link",
            "npm upgrade",
            "npm rum test",
            "npm restart",
            "bun link",
            "yarn upgrade",
            "yarn setup",
            "yarn t",
            "bun t",
            "pnpm exec ./evil.sh",
            "npm exec x",
            "pnpm dlx x",
            "bun x tsc",
            "yarn create x",
            "npm init",
            "npm publish",
            "pnpm pack",
            "pnpm outdated",
            "yarn list",
            "pnpm run",
            "npm",
            "make test lint",
            "just test x",
        ],
        &json!(["script unresolved"]),
    );
}

#[test]
fn installs_builtins_and_known_tools_are_unbound() {
    let (root, home) = fixture();
    let tools = [
        "cargo",
        "go",
        "pytest",
        "vitest",
        "jest",
        "tsc",
        "eslint",
        "prettier",
        "rustc",
        "rustfmt",
        "clippy-driver",
        "ruff",
        "mypy",
        "buf",
        "tofu",
    ];
    let commands: Vec<String> = tools.iter().map(|t| format!("{t} --version")).collect();
    let mut all: Vec<&str> = commands.iter().map(String::as_str).collect();
    all.extend([
        "pnpm install --frozen-lockfile",
        "npm ci",
        "npm i",
        "yarn add left-pad",
        "bun install",
        "pnpm rebuild",
        "npm rb",
        "cargo test -p x",
        "pytest tests/a.py",
        "bun test",
        "bun build ./src --outdir out",
        "vitest 'a && b'",
        "vitest 'a $(b) `c` ; d'",
        "vitest \"a b | c; d && e\"",
    ]);
    for command in all {
        let (code, out) = json_run(root.path(), home.path(), command);
        assert_eq!(code, 0, "{command}: {out}");
        let d = &out["data"];
        assert_eq!(
            (d["bound"].as_bool(), d["kind"].as_str(), d["text"].as_str()),
            (Some(false), Some("none"), Some("")),
            "{command}"
        );
    }
    let (code, text) = run(root.path(), home.path(), &[], "bun test");
    assert_eq!(code, 0);
    assert!(text.contains("UNBOUND"), "{text}");
}

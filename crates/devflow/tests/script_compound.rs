//! `devflow script -- <command>` refuses anything that is not one simple command,
//! on temp folders that are not git repositories.

use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use tempfile::TempDir;

const COMPOUND: &str = "compound_command: split this into separate checks, one command per \
check; put the steps in a script file the check names";
const SYNTAX: &str =
    "shell_syntax: use plain words only; put the command in a script file the check names";

/// Runs `devflow --repo <root> --json script -- <command>`; returns code and stdout.
fn script(root: &Path, home: &Path, command: &str) -> (i32, Value) {
    let out = Command::new(env!("CARGO_BIN_EXE_devflow"))
        .arg("--repo")
        .arg(root)
        .args(["--json", "script", "--"])
        .args(command.split(' '))
        .env("HOME", home)
        .output()
        .expect("devflow runs");
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let all = serde_json::from_str(&text).unwrap_or_else(|_| panic!("json: {text}"));
    (out.status.code().expect("exit code"), all)
}

/// Asserts the command exits 1 with head `script unresolved`, the reason line and no text.
fn refused(root: &Path, home: &Path, command: &str, reason: &str) {
    let (code, all) = script(root, home, command);
    assert_eq!(code, 1, "{command}: {all}");
    assert_eq!(
        all["head"],
        serde_json::json!(["script unresolved", reason]),
        "{command}"
    );
    assert!(all["data"].get("text").is_none(), "{command}: {all}");
}

fn fixture() -> (TempDir, TempDir) {
    let (root, home) = (TempDir::new().expect("root"), TempDir::new().expect("home"));
    let package = r#"{"scripts": {"test": "vitest run"}}"#;
    fs::write(root.path().join("package.json"), package).expect("package");
    fs::write(root.path().join("check.sh"), "echo check\n").expect("check");
    fs::write(root.path().join("evil.sh"), "echo evil\n").expect("evil");
    fs::create_dir(root.path().join("scripts")).expect("dir");
    fs::write(root.path().join("scripts/ci.sh"), "echo ci\n").expect("ci");
    (root, home)
}

/// Asserts every command is refused with the same reason.
fn all_refused(commands: &[&str], reason: &str) {
    let (root, home) = fixture();
    for command in commands {
        refused(root.path(), home.path(), command, reason);
    }
}

#[test]
fn control_operators_are_compound() {
    all_refused(
        &[
            "echo ok && ./check.sh",
            "cd . && pnpm test",
            "FOO=1 npm test && rm -rf /",
            "true || false",
            "a; b",
            "a | b",
            "a & b",
            "npm test\nrm x",
        ],
        COMPOUND,
    );
}

#[test]
fn every_other_shell_character_is_shell_syntax() {
    all_refused(
        &[
            "echo $(date)",
            "echo `date`",
            "echo \"$(date)\"",
            "echo \"`date`\"",
            "echo \\\"; rm x",
            "en\\v ./evil.sh",
            "\\env ./evil.sh",
            "$SHELL ./evil.sh",
            "cat <(./evil.sh)",
            "( ./evil.sh )",
            "! ./evil.sh",
            "foo $'\\'' ; ./evil.sh",
            "echo $\"x\"",
            "npm test 2>&1",
            "echo *.sh",
            "echo a#b c~",
            "echo { a }",
            "echo 'unterminated",
            "echo \"unterminated",
            "echo 'a\rb' \u{e9}",
        ],
        SYNTAX,
    );
}

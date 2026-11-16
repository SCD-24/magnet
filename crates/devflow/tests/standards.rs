//! `devflow standards check`: file, function and nesting limits from a rules JSON.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

fn devflow(dir: &Path, home: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_devflow"))
        .args(args)
        .current_dir(dir)
        .env("HOME", home)
        .output()
        .expect("devflow runs")
}

/// An empty repo (only `.git`), a separate HOME, and the files written into the repo.
fn repo_with(files: &[(&str, String)]) -> (TempDir, TempDir) {
    let repo = TempDir::new().expect("temp repo");
    let home = TempDir::new().expect("temp home");
    fs::create_dir(repo.path().join(".git")).expect("git dir");
    for (name, text) in files {
        fs::write(repo.path().join(name), text).expect("write file");
    }
    (repo, home)
}

fn check(repo: &TempDir, home: &TempDir, file: &str, rules: &str) -> (i32, String) {
    let args = ["standards", "check", file, "--rules", rules];
    let out = devflow(repo.path(), home.path(), &args);
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    (out.status.code().expect("exit code"), text)
}

/// A Rust function of `body` statement lines.
fn rust_fn(name: &str, body: usize) -> String {
    let lines = "    let _x = 1;\n".repeat(body);
    format!("fn {name}() {{\n{lines}}}\n")
}

#[test]
fn flags_a_long_function_with_line_and_measure_but_not_a_short_one() {
    let source = format!("{}\n{}", rust_fn("short", 2), rust_fn("long", 10));
    let (repo, home) = repo_with(&[("a.rs", source)]);
    let (code, out) = check(&repo, &home, "a.rs", r#"{"maxFunctionLines": 8}"#);
    assert_eq!(code, 1, "{out}");
    assert!(
        out.contains("a.rs:6 function long lines 12 (max 8)"),
        "{out}"
    );
    assert!(!out.contains("short"), "{out}");
}

#[test]
fn flags_deep_nesting_in_braces_and_ignores_braces_in_strings() {
    let source = "fn deep(a: bool) {\n    if a {\n        if a {\n            if a {\n                let _s = \"{{{{\";\n            }\n        }\n    }\n}\n";
    let (repo, home) = repo_with(&[("d.rs", source.to_owned())]);
    let (code, out) = check(&repo, &home, "d.rs", r#"{"maxNesting": 2}"#);
    assert_eq!(code, 1, "{out}");
    assert!(
        out.contains("d.rs:1 function deep nesting 3 (max 2)"),
        "{out}"
    );
    let (code, out) = check(&repo, &home, "d.rs", r#"{"maxNesting": 3}"#);
    assert_eq!(code, 0, "{out}");
}

#[test]
fn measures_indent_bodies_for_python() {
    let source = "def walk(a):\n    if a:\n        for i in a:\n            print(i)\n\ndef after():\n    pass\n";
    let (repo, home) = repo_with(&[("w.py", source.to_owned())]);
    let (code, out) = check(
        &repo,
        &home,
        "w.py",
        r#"{"maxNesting": 1, "maxFunctionLines": 3}"#,
    );
    assert_eq!(code, 1, "{out}");
    assert!(
        out.contains("w.py:1 function walk nesting 2 (max 1)"),
        "{out}"
    );
    assert!(
        out.contains("w.py:1 function walk lines 4 (max 3)"),
        "{out}"
    );
    assert!(!out.contains("after"), "{out}");
}

#[test]
fn flags_a_long_file_and_skips_rules_that_are_absent() {
    let source = "// line\n".repeat(30) + &rust_fn("big", 40);
    let (repo, home) = repo_with(&[("f.rs", source)]);
    let (code, out) = check(&repo, &home, "f.rs", r#"{"maxFileLines": 50}"#);
    assert_eq!(code, 1, "{out}");
    assert!(out.contains("f.rs:1 file 72 (max 50)"), "{out}");
    assert!(!out.contains("function"), "{out}");
    let (code, out) = check(&repo, &home, "f.rs", "{}");
    assert_eq!(code, 0, "{out}");
}

#[test]
fn invalid_rules_or_arguments_are_a_usage_error() {
    let (repo, home) = repo_with(&[("a.rs", rust_fn("f", 1))]);
    for rules in [
        "not json",
        "[1]",
        r#"{"maxNesting": "3"}"#,
        r#"{"maxLines": 3}"#,
    ] {
        let args = ["standards", "check", "a.rs", "--rules", rules];
        let out = devflow(repo.path(), home.path(), &args);
        assert_eq!(out.status.code(), Some(2), "{rules}");
    }
    for args in [
        vec!["standards", "check", "a.rs"],
        vec!["standards", "check", "--rules", "{}"],
    ] {
        let out = devflow(repo.path(), home.path(), &args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
    }
}

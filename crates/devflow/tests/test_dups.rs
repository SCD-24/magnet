//! `devflow test-dups` against small test files tracked in a temp repo.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

const EXIT_OK: i32 = 0;
const EXIT_FINDINGS: i32 = 1;

/// Eight setup lines; the whitespace differs per file where `indent` is used.
const SETUP: [&str; 8] = [
    "const db = connect();",
    "db.reset();",
    "db.seed(users);",
    "const app = build(db);",
    "app.use(auth);",
    "app.start();",
    "app.listen(0);",
    "await ready();",
];

fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .status()
        .expect("git runs");
    assert!(status.success(), "git {args:?} failed");
}

fn repo_with(files: &[(&str, String)]) -> TempDir {
    let repo = TempDir::new().expect("temp repo");
    git(repo.path(), &["init", "-q"]);
    for (name, text) in files {
        let path = repo.path().join(name);
        fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
        fs::write(&path, text).expect("file");
        git(repo.path(), &["add", name]);
    }
    repo
}

/// A file with a comment line (part of the repeated region), the setup block indented by `indent`, then a test.
fn spec(test_name: &str, indent: &str) -> String {
    let setup: Vec<String> = SETUP.iter().map(|line| format!("{indent}{line}")).collect();
    format!(
        "// spec\n{}\nit(\"{test_name}\", () => {{}});\n",
        setup.join("\n")
    )
}

fn test_dups(repo: &Path) -> Output {
    let home = TempDir::new().expect("temp home");
    Command::new(env!("CARGO_BIN_EXE_devflow"))
        .arg("test-dups")
        .current_dir(repo)
        .env("HOME", home.path())
        .output()
        .expect("devflow runs")
}

fn text(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn repeated_block_in_three_files_is_one_group_despite_whitespace() {
    let repo = repo_with(&[
        ("tests/a.test.js", spec("one", "")),
        ("tests/b.test.js", spec("two", "    ")),
        ("src/c.spec.js", spec("three", "\t")),
        ("src/app.js", spec("four", "")),
    ]);

    let out = test_dups(repo.path());

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(EXIT_FINDINGS), "{stdout}");
    assert_eq!(stdout.matches("setup block").count(), 1, "{stdout}");
    assert!(
        stdout.contains("src/c.spec.js:1, tests/a.test.js:1, tests/b.test.js:1"),
        "{stdout}"
    );
    assert!(!stdout.contains("src/app.js"), "{stdout}");
}

#[test]
fn block_in_only_two_files_is_not_reported() {
    let repo = repo_with(&[
        ("tests/a.test.js", spec("one", "")),
        ("tests/b.test.js", spec("two", "")),
    ]);

    let out = test_dups(repo.path());

    assert_eq!(out.status.code(), Some(EXIT_OK), "{}", text(&out));
    assert!(text(&out).contains("0 groups"), "{}", text(&out));
}

#[test]
fn duplicate_test_names_list_every_place() {
    let rust = "#[test]\nfn parses() {}\n";
    let repo = repo_with(&[
        ("tests/a.test.js", "it('works', () => {});\n".to_owned()),
        ("tests/b.test.js", "it(\"works\", () => {});\n".to_owned()),
        ("tests/p.rs", rust.to_owned()),
        ("tests/q.rs", format!("fn helper() {{}}\n{rust}")),
    ]);

    let out = test_dups(repo.path());

    let stdout = text(&out);
    assert_eq!(out.status.code(), Some(EXIT_FINDINGS), "{stdout}");
    assert!(
        stdout.contains("duplicate test name \"works\": tests/a.test.js:1, tests/b.test.js:1"),
        "{stdout}"
    );
    assert!(
        stdout.contains("duplicate test name \"parses\": tests/p.rs:2, tests/q.rs:3"),
        "{stdout}"
    );
    assert!(!stdout.contains("helper"), "{stdout}");
}

#[test]
fn no_test_files_exits_0_with_a_message() {
    let repo = repo_with(&[("src/app.js", "run();\n".to_owned())]);

    let out = test_dups(repo.path());

    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert!(text(&out).contains("no test files found"), "{}", text(&out));
}

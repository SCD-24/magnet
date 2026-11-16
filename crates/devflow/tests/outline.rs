//! `devflow outline` and `devflow symbol`: ctags-backed and the plain-text fallback.

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use tempfile::TempDir;

const MAX_SYMBOL_LINES: usize = 200;
const LONG_BODY_LINES: usize = 300;
const EXIT_OK: i32 = 0;
const EXIT_USAGE: i32 = 2;

const TS: &str =
    "export class Foo {\n  bar(): void {}\n}\nexport function baz() {}\ninterface Shape {}\n";
const RUST: &str = "pub struct Point;\nimpl Point {\n    pub fn go(&self) {}\n}\nfn main() {}\n";
const PYTHON: &str = "class Klass:\n    def meth(self):\n        pass\n\ndef top():\n    pass\n";

/// Where each fixture's declarations are: (line, name).
const TS_DECLS: &[(usize, &str)] = &[(1, "Foo"), (2, "bar"), (4, "baz"), (5, "Shape")];
/// The text fallback has no keyword for a method, so it lists only these.
const TS_FALLBACK_DECLS: &[(usize, &str)] = &[(1, "Foo"), (4, "baz"), (5, "Shape")];
const RUST_DECLS: &[(usize, &str)] = &[(1, "Point"), (3, "go"), (5, "main")];
const PYTHON_DECLS: &[(usize, &str)] = &[(1, "Klass"), (2, "meth"), (5, "top")];

/// How a test runs devflow: with the real PATH, or one holding only git.
#[derive(Clone, Copy, Debug)]
enum Finder {
    Ctags,
    Fallback,
}

struct Fixture {
    repo: TempDir,
    home: TempDir,
    git_only: TempDir,
}

fn on_path(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(program))
        .find(|candidate| candidate.is_file())
}

fn ctags_available() -> bool {
    on_path("ctags").is_some()
}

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

/// A git repo holding `files`, a separate HOME, and a PATH folder with only git in it.
fn fixture(files: &[(&str, String)]) -> Fixture {
    let repo = TempDir::new().expect("temp repo");
    let home = TempDir::new().expect("temp home");
    let git_only = TempDir::new().expect("temp bin");
    symlink(
        on_path("git").expect("git on PATH"),
        git_only.path().join("git"),
    )
    .expect("link git");
    git(repo.path(), &["init", "-q"]);
    for (name, text) in files {
        let path = repo.path().join(name);
        fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
        fs::write(path, text).expect("fixture file");
    }
    git(repo.path(), &["add", "-A"]);
    Fixture {
        repo,
        home,
        git_only,
    }
}

fn devflow(fx: &Fixture, finder: Finder, args: &[&str]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_devflow"));
    command
        .args(args)
        .current_dir(fx.repo.path())
        .env("HOME", fx.home.path());
    if matches!(finder, Finder::Fallback) {
        command.env("PATH", fx.git_only.path());
    }
    command.output().expect("devflow runs")
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn code(output: &Output) -> i32 {
    output.status.code().expect("exit code")
}

/// True when the outline lists `name` on `line` (the kind word varies by finder).
fn lists(text: &str, line: usize, name: &str) -> bool {
    let prefix = format!("{line}: ");
    text.lines()
        .any(|l| l.starts_with(&prefix) && l.ends_with(&format!(" {name}")))
}

fn check_outline(file: &str, source: &str, decls: &[(usize, &str)], finder: Finder) {
    if matches!(finder, Finder::Ctags) && !ctags_available() {
        eprintln!("skipped: ctags is not on PATH");
        return;
    }
    let fx = fixture(&[(file, source.to_owned())]);
    let output = devflow(&fx, finder, &["outline", file]);
    let text = stdout(&output);
    assert_eq!(code(&output), EXIT_OK, "{text}");
    let via = if matches!(finder, Finder::Ctags) {
        "via ctags"
    } else {
        "via text fallback"
    };
    assert!(text.lines().next().expect("head").contains(via), "{text}");
    for (line, name) in decls {
        assert!(
            lists(&text, *line, name),
            "missing {line} {name} in\n{text}"
        );
    }
}

#[test]
fn outline_typescript_fallback() {
    check_outline("src/a.ts", TS, TS_FALLBACK_DECLS, Finder::Fallback);
}

#[test]
fn outline_rust_fallback() {
    check_outline("src/a.rs", RUST, RUST_DECLS, Finder::Fallback);
}

#[test]
fn outline_python_fallback() {
    check_outline("pkg/a.py", PYTHON, PYTHON_DECLS, Finder::Fallback);
}

#[test]
fn outline_typescript_ctags() {
    check_outline("src/a.ts", TS, TS_DECLS, Finder::Ctags);
}

#[test]
fn outline_rust_ctags() {
    check_outline("src/a.rs", RUST, RUST_DECLS, Finder::Ctags);
}

#[test]
fn outline_python_ctags() {
    check_outline("pkg/a.py", PYTHON, PYTHON_DECLS, Finder::Ctags);
}

#[test]
fn outline_of_a_missing_file_is_usage() {
    let fx = fixture(&[("a.ts", TS.to_owned())]);
    let output = devflow(&fx, Finder::Fallback, &["outline", "nope.ts"]);
    assert_eq!(code(&output), EXIT_USAGE);
}

fn check_symbol_stops_at_next_declaration(finder: Finder) {
    if matches!(finder, Finder::Ctags) && !ctags_available() {
        eprintln!("skipped: ctags is not on PATH");
        return;
    }
    let source = "fn first() {\n    let a = 1;\n}\n\nfn second() {\n    let b = 2;\n}\n";
    let fx = fixture(&[("src/lib.rs", source.to_owned())]);
    let output = devflow(&fx, finder, &["symbol", "first"]);
    let text = stdout(&output);
    assert_eq!(code(&output), EXIT_OK, "{text}");
    assert!(text.contains("src/lib.rs:1-3"), "{text}");
    assert!(text.contains("2:     let a = 1;"), "{text}");
    assert!(!text.contains("second"), "{text}");
}

#[test]
fn symbol_stops_at_next_declaration_fallback() {
    check_symbol_stops_at_next_declaration(Finder::Fallback);
}

#[test]
fn symbol_stops_at_next_declaration_ctags() {
    check_symbol_stops_at_next_declaration(Finder::Ctags);
}

#[test]
fn symbol_prints_at_most_200_lines_and_says_it_cut() {
    let body = "    let x = 1;\n".repeat(LONG_BODY_LINES);
    let fx = fixture(&[("big.rs", format!("fn big() {{\n{body}}}\n"))]);
    let output = devflow(&fx, Finder::Fallback, &["symbol", "big"]);
    let text = stdout(&output);
    assert_eq!(code(&output), EXIT_OK, "{text}");
    let numbered = text
        .lines()
        .filter(|l| {
            l.split_once(": ")
                .is_some_and(|(n, _)| n.parse::<usize>().is_ok())
        })
        .count();
    assert_eq!(numbered, MAX_SYMBOL_LINES, "{text}");
    assert!(
        text.contains(&format!("cut at {MAX_SYMBOL_LINES} lines")),
        "{text}"
    );
}

#[test]
fn symbol_scope_limits_the_search() {
    let files = [
        ("a/one.py", "def shared():\n    return 1\n".to_owned()),
        ("b/two.py", "def shared():\n    return 2\n".to_owned()),
    ];
    let fx = fixture(&files);
    let all = stdout(&devflow(&fx, Finder::Fallback, &["symbol", "shared"]));
    assert!(
        all.contains("a/one.py") && all.contains("b/two.py"),
        "{all}"
    );
    let scoped = stdout(&devflow(
        &fx,
        Finder::Fallback,
        &["symbol", "shared", "--scope", "b"],
    ));
    assert!(
        scoped.contains("b/two.py") && !scoped.contains("a/one.py"),
        "{scoped}"
    );
}

#[test]
fn symbol_without_a_name_or_with_a_bad_scope_is_usage() {
    let fx = fixture(&[("a.ts", TS.to_owned())]);
    assert_eq!(
        code(&devflow(&fx, Finder::Fallback, &["symbol"])),
        EXIT_USAGE
    );
    let bad = devflow(&fx, Finder::Fallback, &["symbol", "Foo", "--scope", "nope"]);
    assert_eq!(code(&bad), EXIT_USAGE);
}

#[test]
fn symbol_with_no_match_says_so() {
    let fx = fixture(&[("a.ts", TS.to_owned())]);
    let text = stdout(&devflow(&fx, Finder::Fallback, &["symbol", "absent"]));
    assert!(text.contains("0 declaration(s)"), "{text}");
}

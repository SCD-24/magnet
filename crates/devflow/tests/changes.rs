//! `devflow changes <base>..<head>`: changed files, check files, added skip markers
//! and the dependency hash, on temp repos. Config and lockfile names are data here.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

/// sha256 of the empty string.
const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const REFUSED: &str = "refused: grafts or a shallow repository";

/// Runs git in `dir`; returns its trimmed stdout.
fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?} failed");
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// A temp repo, a temp HOME and the commits made so far.
struct Fixture {
    repo: TempDir,
    home: TempDir,
    commits: Vec<String>,
}

impl Fixture {
    fn new() -> Self {
        let fixture = Self {
            repo: TempDir::new().expect("repo"),
            home: TempDir::new().expect("home"),
            commits: Vec::new(),
        };
        let root = fixture.repo.path();
        git(root, &["init", "-q"]);
        git(root, &["config", "user.name", "Test"]);
        git(root, &["config", "user.email", "test@example.invalid"]);
        fixture
    }

    /// A fixture with a first commit holding `first` and a second holding `second`
    /// with `removed` deleted.
    fn two(first: &[(&str, &str)], second: &[(&str, &str)], removed: &[&str]) -> Self {
        let mut fixture = Self::new();
        fixture.commit(first, &[]);
        fixture.commit(second, removed);
        fixture
    }

    fn root(&self) -> &Path {
        self.repo.path()
    }

    fn commit(&mut self, files: &[(&str, &str)], removed: &[&str]) -> String {
        for (name, text) in files {
            let path = self.root().join(name);
            fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
            fs::write(path, text).expect("write");
        }
        for name in removed {
            fs::remove_file(self.root().join(name)).expect("remove");
        }
        git(self.root(), &["add", "-A"]);
        git(self.root(), &["commit", "-q", "--allow-empty", "-m", "c"]);
        let id = git(self.root(), &["rev-parse", "HEAD"]);
        self.commits.push(id.clone());
        id
    }

    /// `<first commit>..<last commit>`.
    fn range(&self) -> String {
        format!(
            "{}..{}",
            self.commits[0],
            self.commits[self.commits.len() - 1]
        )
    }
}

/// Runs devflow on `repo` with `args`; returns exit code, stdout and stderr.
fn devflow(repo: &Path, home: &Path, args: &[&str]) -> (i32, String, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_devflow"))
        .arg("--repo")
        .arg(repo)
        .args(args)
        .current_dir(home)
        .env("HOME", home)
        .output()
        .expect("devflow runs");
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    let code = out.status.code().expect("exit code");
    (code, text(&out.stdout), text(&out.stderr))
}

/// The `data` of `changes --machine <range>` on `repo`; asserts exit 0.
fn data_at(repo: &Path, home: &Path, range: &str) -> Value {
    let (code, out, err) = devflow(repo, home, &["changes", "--machine", range]);
    assert_eq!(code, 0, "{out}{err}");
    let all: Value = serde_json::from_str(&out).expect("json");
    all["data"].clone()
}

fn data(fixture: &Fixture) -> Value {
    data_at(fixture.root(), fixture.home.path(), &fixture.range())
}

fn strings(value: &Value) -> Vec<String> {
    let list = value.as_array().expect("array");
    list.iter()
        .map(|v| v.as_str().expect("str").to_owned())
        .collect()
}

fn executable(dir: &Path, name: &str, body: &str) -> String {
    let path = dir.join(name);
    fs::write(&path, format!("#!/bin/sh\n{body}\n")).expect("script");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod");
    path.display().to_string()
}

#[test]
fn an_added_source_file_is_not_a_check_file() {
    let fixture = Fixture::two(&[("a.txt", "x\n")], &[("src/app.py", "print(1)\n")], &[]);
    let d = data(&fixture);
    let entry = serde_json::json!({ "path": "src/app.py", "status": "A" });
    assert_eq!(d["changed"], serde_json::json!([entry]));
    assert_eq!(d["truncated"], false);
    assert!(strings(&d["checkFiles"]).is_empty(), "{d}");
    assert!(strings(&d["skipMarkers"]).is_empty(), "{d}");
    assert_eq!(d["depsHash"], EMPTY_SHA256);
    assert_eq!(d["listsVersion"], 2);
}

#[test]
fn a_manifest_a_ci_file_gitattributes_and_a_deleted_test_are_check_files() {
    let first = [
        ("package.json", "{}\n"),
        ("tests/test_a.py", "def test_a(): pass\n"),
        ("src/x.py", "x = 1\n"),
    ];
    let second = [
        ("package.json", "{\"name\": \"x\"}\n"),
        // A data path the check-file classifier must recognise, not a product reference.
        (".github/workflows/ci.yml", "on: push\n"),
        (".gitattributes", "* text=auto\n"),
        ("src/x.py", "x = 2\n"),
    ];
    let fixture = Fixture::two(&first, &second, &["tests/test_a.py"]);
    let d = data(&fixture);
    let mut checks = strings(&d["checkFiles"]);
    checks.sort();
    let expected = [
        ".gitattributes",
        ".github/workflows/ci.yml",
        "package.json",
        "tests/test_a.py",
    ];
    assert_eq!(checks, expected);
    let (code, out, _) = devflow(
        fixture.root(),
        fixture.home.path(),
        &["changes", &fixture.range()],
    );
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("D tests/test_a.py check"), "{out}");
    assert!(out.contains("M src/x.py\n"), "{out}");
}

#[test]
fn every_listed_check_file_name_is_a_check_file() {
    let names = "jest.config.js vitest.config.ts playwright.config.ts pytest.ini tox.ini \
        conftest.py .mocharc.json karma.conf.js Makefile makefile justfile Justfile .npmrc \
        .yarnrc .yarnrc.yml .pnpmfile.cjs pnpm-workspace.yaml bunfig.toml setup.cfg \
        noxfile.py GNUmakefile build.gradle.kts vite.config.ts settings.gradle.kts deno.json \
        deno.jsonc rules.mk .yarn/releases/yarn-4.cjs .cargo/config .cargo/config.toml \
        sub/.cargo/config.toml sub/Cargo.toml";
    let names: Vec<&str> = names.split_whitespace().collect();
    let mut second: Vec<(&str, &str)> = names.iter().map(|name| (*name, "x\n")).collect();
    second.push(("src/plain.rs", "x\n"));
    let fixture = Fixture::two(&[("a.txt", "x\n")], &second, &[]);
    let checks = strings(&data(&fixture)["checkFiles"]);
    for name in &names {
        assert!(
            checks.iter().any(|c| c == *name),
            "{name} missing from {checks:?}"
        );
    }
    assert!(!checks.iter().any(|c| c == "src/plain.rs"), "{checks:?}");
}

#[test]
fn an_added_skip_is_a_marker_and_a_removed_one_is_not() {
    let fixture = Fixture::two(
        &[("a.test.js", "it.skip('old', f)\n")],
        &[
            ("a.test.js", "\n"),
            ("b.test.js", "ok()\nit.skip('new', f)\n"),
        ],
        &[],
    );
    assert_eq!(strings(&data(&fixture)["skipMarkers"]), ["b.test.js:2"]);
}

#[test]
fn a_marker_in_a_quoted_path_is_found() {
    let name = "q\"b\\c.test.js";
    let fixture = Fixture::two(&[("a.txt", "x\n")], &[(name, "it.skip('x', f)\n")], &[]);
    assert_eq!(
        strings(&data(&fixture)["skipMarkers"]),
        [format!("{name}:1")]
    );
}

#[test]
fn every_listed_marker_is_a_marker() {
    let markers = "describe.skip( xit( xdescribe( xtest( #[ignore] @Ignore @Disabled \
        @pytest.mark.skip t.Skip( @unittest.skip it.only( fit( fdescribe( pytest.skip( \
        @pytest.mark.xfail it.todo( @skipIf";
    let markers: Vec<&str> = markers.split_whitespace().collect();
    let mut text = String::from("plain()\n");
    for marker in &markers {
        text.push_str(marker);
        text.push('\n');
    }
    let fixture = Fixture::two(&[("a.txt", "x\n")], &[("m.txt", &text)], &[]);
    let found = strings(&data(&fixture)["skipMarkers"]);
    let expected: Vec<String> = (2..=markers.len() + 1)
        .map(|n| format!("m.txt:{n}"))
        .collect();
    assert_eq!(found, expected);
}

#[test]
fn deps_hash_changes_with_a_lockfile_and_not_with_a_source_file() {
    let mut fixture = Fixture::new();
    let first = fixture.commit(&[("Cargo.lock", "v1\n"), ("src/a.rs", "1\n")], &[]);
    let source = fixture.commit(&[("src/a.rs", "2\n")], &[]);
    let lock = fixture.commit(&[("Cargo.lock", "v2\n")], &[]);
    let (root, home) = (fixture.root(), fixture.home.path());
    let hash = |head: &str| data_at(root, home, &format!("{first}..{head}"))["depsHash"].clone();
    let blob = git(root, &["rev-parse", &format!("{first}:Cargo.lock")]);
    let expected = hex::encode(Sha256::digest(format!("Cargo.lock\0{blob}\n")));
    assert_eq!(hash(&first), expected.as_str());
    assert_eq!(hash(&source), hash(&first));
    assert_ne!(hash(&lock), hash(&first));
}

fn many_files(count: usize) -> Fixture {
    let names: Vec<String> = (0..count).map(|n| format!("f/{n:05}.txt")).collect();
    let files: Vec<(&str, &str)> = names.iter().map(|name| (name.as_str(), "x\n")).collect();
    Fixture::two(&[("a.txt", "x\n")], &files, &[])
}

#[test]
fn a_2001_file_change_is_truncated_to_2000() {
    let d = data(&many_files(2001));
    assert_eq!(d["changed"].as_array().expect("changed").len(), 2000);
    assert_eq!(d["truncated"], true);
}

#[test]
fn a_2000_file_change_prints_all_2000_with_machine() {
    let d = data(&many_files(2000));
    assert_eq!(d["changed"].as_array().expect("changed").len(), 2000);
    assert_eq!(d["truncated"], false);
}

#[test]
fn a_malformed_range_is_a_usage_error() {
    let fixture = Fixture::two(&[("a.txt", "x\n")], &[("b.txt", "y\n")], &[]);
    let (base, head) = (&fixture.commits[0], &fixture.commits[1]);
    let short = format!("{}..{head}", &base[..12]);
    let three = format!("{base}...{head}");
    let named = format!("HEAD~1..{head}");
    let option = format!("--output=x..{head}");
    let cases: [&[&str]; 6] = [
        &[],
        &[&short],
        &[&three],
        &[&named],
        &[&option],
        &[head, head],
    ];
    for args in cases {
        let mut all = vec!["changes"];
        all.extend_from_slice(args);
        let (code, out, _) = devflow(fixture.root(), fixture.home.path(), &all);
        assert_eq!(code, 2, "{args:?}: {out}");
    }
}

#[test]
fn a_replace_ref_does_not_hide_a_manifest_change() {
    let mut fixture = Fixture::new();
    let base = fixture.commit(&[("package.json", "{}\n"), ("a.txt", "1\n")], &[]);
    let head = fixture.commit(&[("package.json", "{\"x\": 1}\n")], &[]);
    git(fixture.root(), &["checkout", "-q", &base]);
    let decoy = fixture.commit(&[("a.txt", "2\n")], &[]);
    git(fixture.root(), &["replace", &head, &decoy]);
    let d = data_at(
        fixture.root(),
        fixture.home.path(),
        &format!("{base}..{head}"),
    );
    assert_eq!(strings(&d["checkFiles"]), ["package.json"]);
}

#[test]
fn a_grafts_file_is_refused() {
    let fixture = Fixture::two(&[("a.txt", "x\n")], &[("b.txt", "y\n")], &[]);
    let info = fixture.root().join(".git/info");
    fs::create_dir_all(&info).expect("info");
    fs::write(info.join("grafts"), format!("{}\n", fixture.commits[1])).expect("grafts");
    let (code, _, err) = devflow(
        fixture.root(),
        fixture.home.path(),
        &["changes", &fixture.range()],
    );
    assert_eq!((code, err.trim()), (2, REFUSED));
}

#[test]
fn a_shallow_repository_is_refused() {
    let fixture = Fixture::two(&[("a.txt", "x\n")], &[("b.txt", "y\n")], &[]);
    let shallow = fixture.root().join(".git/shallow");
    fs::write(shallow, format!("{}\n", fixture.commits[1])).expect("shallow");
    let (code, _, err) = devflow(
        fixture.root(),
        fixture.home.path(),
        &["changes", &fixture.range()],
    );
    assert_eq!((code, err.trim()), (2, REFUSED));
}

#[test]
fn a_configured_external_diff_is_not_run() {
    let fixture = Fixture::two(&[("a.txt", "x\n")], &[("a.test.js", "it.skip(f)\n")], &[]);
    let before = data(&fixture);
    let marker = fixture.home.path().join("ran");
    let tool = executable(
        fixture.home.path(),
        "ext.sh",
        &format!("touch {}", marker.display()),
    );
    git(fixture.root(), &["config", "diff.external", &tool]);
    assert_eq!(data(&fixture), before);
    assert!(!marker.exists(), "the external diff ran");
}

#[test]
fn a_textconv_driver_is_not_run() {
    let marker_dir = TempDir::new().expect("tools");
    let marker = marker_dir.path().join("ran");
    let body = format!("touch {}\necho 'it.skip(hidden)'", marker.display());
    let tool = executable(marker_dir.path(), "conv.sh", &body);
    let fixture = Fixture::two(
        &[(".gitattributes", "*.txt diff=conv\n")],
        &[("a.txt", "plain\n")],
        &[],
    );
    git(fixture.root(), &["config", "diff.conv.textconv", &tool]);
    assert_eq!(
        strings(&data(&fixture)["skipMarkers"]),
        Vec::<String>::new()
    );
    assert!(!marker.exists(), "the textconv driver ran");
}

#[test]
fn a_bare_repository_works() {
    let fixture = Fixture::two(&[("a.txt", "x\n")], &[("package.json", "{}\n")], &[]);
    let outer = TempDir::new().expect("outer");
    let bare = outer.path().join("bare.git");
    let source = fixture.root().display().to_string();
    git(
        outer.path(),
        &["clone", "-q", "--bare", &source, "bare.git"],
    );
    let d = data_at(&bare, fixture.home.path(), &fixture.range());
    assert_eq!(strings(&d["checkFiles"]), ["package.json"]);
    let (code, _, _) = devflow(&bare, fixture.home.path(), &["map"]);
    assert_eq!(code, 2, "other commands keep refusing a bare repository");
}

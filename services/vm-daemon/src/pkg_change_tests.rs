//! Tests of the local `.deb` capture of `exec_root`: the command tokenizer, the pre-run copy and
//! its refusals, and the post-run check against dpkg.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::host::{FakeHost, Host};
use crate::pkg_change::{
    deb_candidates, finish, prepare, Prepared, DEB_DIR, MAX_DEBS, MAX_DEB_BYTES,
};

const HOME: &str = "/home/agent-x";
const DEB: &str = "/home/agent-x/hello.deb";
const FIELDS: &str = "Package: hello\nVersion: 2.10-3\n";
const QUERY: &str = "dpkg-query -W --showformat=${Version} ${Status}\\n";
const SHA: &str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

fn paths(v: &[&str]) -> Vec<PathBuf> {
    v.iter().map(PathBuf::from).collect()
}

fn stat(path: &str) -> String {
    format!("stat -c %F:%s -- {path}")
}

/// A host where `HOME` and every path in `debs` are real regular files in the home, and the
/// copies hash to `SHA` and read as `fields`.
fn host_with(debs: &[&str], fields: &str) -> Arc<FakeHost> {
    let host = Arc::new(FakeHost::new());
    for path in [HOME].iter().chain(debs) {
        host.reply(&format!("readlink -e -- {path}"), 0, &format!("{path}\n"));
        host.reply(&stat(path), 0, "regular file:9\n");
    }
    host.reply(&stat(DEB_DIR), 0, "regular file:9\n");
    host.reply("sha256sum -- ", 0, &format!("{SHA}  copy\n"));
    host.reply("dpkg-deb -f", 0, fields);
    host
}

fn dyn_host(fake: &Arc<FakeHost>) -> Arc<dyn Host> {
    fake.clone()
}

async fn prepare_on(fake: &Arc<FakeHost>, debs: &[&str]) -> Vec<Prepared> {
    prepare(&dyn_host(fake), &paths(debs), Path::new(HOME)).await
}

fn ran(fake: &FakeHost, program: &str) -> Vec<String> {
    let prefix = format!("{program} ");
    fake.lines()
        .into_iter()
        .filter(|l| l.starts_with(&prefix))
        .collect()
}

#[test]
fn candidates_honour_quotes_escapes_tilde_and_relative_paths() {
    let home = Path::new(HOME);
    let got = deb_candidates(
        r#"dpkg -i "my pkg.deb" 'a b.deb' c\ d.deb ~/x.deb ~ ./sub/y.deb /opt/z.deb notes.txt deb"#,
        home,
    );
    assert_eq!(
        got,
        paths(&[
            "/home/agent-x/my pkg.deb",
            "/home/agent-x/a b.deb",
            "/home/agent-x/c d.deb",
            "/home/agent-x/x.deb",
            "/home/agent-x/sub/y.deb",
            "/opt/z.deb",
        ])
    );
}

#[test]
fn candidates_are_deduplicated_and_capped() {
    let home = Path::new(HOME);
    assert_eq!(
        deb_candidates("apt install ./a.deb a.deb ~/a.deb", home),
        paths(&["/home/agent-x/a.deb"])
    );
    let many: Vec<String> = (0..20).map(|i| format!("{i}.deb")).collect();
    let got = deb_candidates(&many.join(" "), home);
    assert_eq!(got.len(), MAX_DEBS);
    assert_eq!(got[0], PathBuf::from("/home/agent-x/0.deb"));
}

#[tokio::test]
async fn no_candidates_run_nothing() {
    let fake = host_with(&[], FIELDS);
    assert!(prepare_on(&fake, &[]).await.is_empty(), "nothing prepared");
    assert!(fake.lines().is_empty(), "{:?}", fake.lines());
}

#[tokio::test]
async fn prepare_copies_without_following_symlinks_then_hashes_and_reads_the_copy() {
    let fake = host_with(&[DEB], FIELDS);
    let got = prepare_on(&fake, &[DEB]).await;
    assert_eq!(got.len(), 1, "{got:?}");
    let p = &got[0];
    assert_eq!(
        (p.package.as_str(), p.version.as_str(), p.sha256.as_str()),
        ("hello", "2.10-3", SHA)
    );
    assert_eq!(p.path, PathBuf::from(DEB));
    let rm = ran(&fake, "rm");
    assert_eq!(rm.len(), 1, "{rm:?}");
    let copy = rm[0].strip_prefix("rm -f -- ").unwrap().to_string();
    assert!(copy.starts_with(DEB_DIR), "{copy}");
    let count = (MAX_DEB_BYTES >> 20) + 1;
    assert_eq!(
        fake.lines(),
        [
            format!("install -d -m 0700 {DEB_DIR}"),
            format!("readlink -e -- {HOME}"),
            stat(DEB),
            format!("readlink -e -- {DEB}"),
            format!("dd if={DEB} of={copy} bs=1M count={count} iflag=nofollow,nonblock oflag=nofollow conv=excl status=none"),
            format!("chmod 0600 -- {copy}"),
            stat(&copy),
            format!("sha256sum -- {copy}"),
            format!("dpkg-deb -f {copy} Package Version"),
            format!("rm -f -- {copy}"),
        ],
        "the hash and the fields come from root's copy, which is gone once they are read"
    );
}

#[tokio::test]
async fn prepare_records_the_resolved_real_path_not_the_path_as_typed() {
    let typed = "/home/agent-x/dl/../hello.deb";
    let fake = host_with(&[typed], FIELDS);
    fake.reply(&format!("readlink -e -- {typed}"), 0, &format!("{DEB}\n"));
    fake.reply(&stat(DEB), 0, "regular file:9\n");
    let got = prepare_on(&fake, &[typed]).await;
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0].path, PathBuf::from(DEB));
    let dd = ran(&fake, "dd");
    assert!(dd[0].starts_with(&format!("dd if={DEB} ")), "{dd:?}");
}

#[tokio::test]
async fn prepare_skips_versions_over_128_chars_and_paths_over_512_chars() {
    let long_path = format!("{HOME}/{}.deb", "p".repeat(512 - HOME.len() - 5));
    assert_eq!(long_path.len(), 512);
    let too_long = format!("{HOME}/{}.deb", "p".repeat(512 - HOME.len() - 4));
    let fake = host_with(&[&long_path, &too_long], FIELDS);
    let got = prepare_on(&fake, &[&long_path, &too_long]).await;
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0].path, PathBuf::from(&long_path));

    for (len, kept) in [(128, 1), (129, 0)] {
        let fields = format!("Package: hello\nVersion: {}\n", "1".repeat(len));
        let fake = host_with(&[DEB], &fields);
        assert_eq!(prepare_on(&fake, &[DEB]).await.len(), kept, "{len}");
        assert_eq!(
            ran(&fake, "rm").len(),
            1,
            "{len}: the copy is gone either way"
        );
    }
}

#[tokio::test]
async fn prepare_refuses_symlinks_directories_outside_paths_and_oversize_files() {
    let link = "/home/agent-x/link.deb";
    let dir = "/home/agent-x/dir.deb";
    let outside = "/home/agent-x/escape.deb";
    let big = "/home/agent-x/big.deb";
    let missing = "/home/agent-x/missing.deb";
    let fake = host_with(&[link, dir, outside, big], FIELDS);
    fake.reply(&stat(link), 0, "symbolic link:12\n");
    fake.reply(&stat(dir), 0, "directory:4096\n");
    fake.reply(
        &format!("readlink -e -- {outside}"),
        0,
        "/home/agent-xy/escape.deb\n",
    );
    fake.reply(
        &stat(big),
        0,
        &format!("regular file:{}\n", MAX_DEB_BYTES + 1),
    );
    fake.reply(&stat(missing), 1, "");
    let got = prepare_on(&fake, &[link, dir, outside, big, missing]).await;
    assert_eq!(got, Vec::<Prepared>::new());
    assert!(
        ran(&fake, "dd").is_empty(),
        "nothing is copied: {:?}",
        fake.lines()
    );
}

#[tokio::test]
async fn a_copy_that_is_not_a_regular_file_within_the_cap_is_refused_and_deleted() {
    let fake = host_with(&[DEB], FIELDS);
    let too_big = format!("regular file:{}\n", MAX_DEB_BYTES + 1);
    fake.reply(&stat(DEB_DIR), 0, &too_big);
    assert!(prepare_on(&fake, &[DEB]).await.is_empty(), "refused");
    assert!(ran(&fake, "sha256sum").is_empty(), "never hashed");
    let rm = ran(&fake, "rm");
    assert_eq!(rm.len(), 1);
    assert!(rm[0].starts_with(&format!("rm -f -- {DEB_DIR}/")), "{rm:?}");
}

#[tokio::test]
async fn prepare_skips_denied_and_malformed_package_names_and_deletes_their_copies() {
    for fields in [
        "Package: sudo\nVersion: 1\n",
        "Package: pkexec\nVersion: 1\n",
        "Package: Bad_Name\nVersion: 1\n",
        "Package: ok\nVersion: \n",
        "Version: 1\n",
    ] {
        let fake = host_with(&[DEB], fields);
        let got = prepare_on(&fake, &[DEB]).await;
        assert!(got.is_empty(), "{fields:?}: {got:?}");
        assert_eq!(ran(&fake, "rm").len(), 1, "{fields:?}");
    }
}

/// Two prepared files: hello 2.10-3 and other 1.0.
async fn two_prepared() -> Vec<Prepared> {
    let mut out = Vec::new();
    let other = "/home/agent-x/other.deb";
    let fields = [(DEB, FIELDS), (other, "Package: other\nVersion: 1.0\n")];
    for (path, fields) in fields {
        out.extend(prepare_on(&host_with(&[path], fields), &[path]).await);
    }
    assert_eq!(out.len(), 2);
    out
}

fn dpkg_lists(fake: &FakeHost, package: &str, status_line: &str) {
    fake.reply(&format!("{QUERY} {package}"), 0, status_line);
}

#[tokio::test]
async fn finish_reports_only_packages_fully_installed_at_their_version() {
    let prepared = two_prepared().await;
    let fake = Arc::new(FakeHost::new());
    dpkg_lists(&fake, "hello", "2.10-3 install ok installed\n");
    dpkg_lists(&fake, "other", "1.0 install ok unpacked\n");
    let got = finish(&dyn_host(&fake), prepared, true).await;
    assert_eq!(
        got.len(),
        1,
        "an unpacked-only package is not reported: {got:?}"
    );
    assert_eq!(
        (got[0].package.as_str(), got[0].version.as_str()),
        ("hello", "2.10-3")
    );
    assert_eq!((got[0].path.as_str(), got[0].sha256.as_str()), (DEB, SHA));
    assert!(ran(&fake, "rm").is_empty(), "the copies are already gone");
}

#[tokio::test]
async fn finish_skips_other_versions_and_reports_nothing_after_an_unclean_exit_or_a_failing_query()
{
    let fake = Arc::new(FakeHost::new());
    dpkg_lists(&fake, "hello", "2.0 install ok installed\n");
    dpkg_lists(&fake, "other", "1.0 install ok installed\n");
    let got = finish(&dyn_host(&fake), two_prepared().await, true).await;
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0].package, "other");
    let asked = ran(&fake, "dpkg-query").len();
    let none = finish(&dyn_host(&fake), two_prepared().await, false).await;
    assert!(none.is_empty(), "{none:?}");
    assert_eq!(ran(&fake, "dpkg-query").len(), asked, "dpkg is not asked");
    let failing = Arc::new(FakeHost::new());
    failing.reply("dpkg-query -W", 2, "");
    let got = finish(&dyn_host(&failing), two_prepared().await, true).await;
    assert!(got.is_empty(), "{got:?}");
}

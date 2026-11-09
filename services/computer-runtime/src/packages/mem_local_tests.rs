//! Local-deb approvals in the in-memory store: a newer deb replaces the row, an apt approval
//! never downgrades a deb row, and rows stay per user.

use std::sync::Arc;

use super::store::{DebEntry, LocalDeb, PackageSource, PackageStore};
use super::PackagesMem;
use crate::clock::FakeClock;

const SHA_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn entry(version: &str, sha256: &str) -> DebEntry {
    DebEntry {
        package: "tool".into(),
        version: version.into(),
        path: format!("/home/user/tool_{version}.deb"),
        sha256: sha256.into(),
    }
}

fn local(e: &DebEntry) -> LocalDeb {
    LocalDeb {
        path: e.path.clone(),
        sha256: e.sha256.clone(),
        version: e.version.clone(),
    }
}

#[tokio::test]
async fn approve_deb_records_a_deb_row_and_a_newer_one_replaces_it() {
    let clock = Arc::new(FakeClock::new(100));
    let s = PackagesMem::with_clock(clock.clone());
    let (old, new) = (entry("1.0", SHA_A), entry("2.0", SHA_B));
    s.approve_deb("u1", "a1", &old).await.unwrap();
    clock.advance(5);
    s.approve_deb("u1", "a2", &new).await.unwrap();

    let rows = s.approved("u1").await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].source, PackageSource::Deb);
    assert_eq!(rows[0].deb, Some(local(&new)));
    assert_eq!(rows[0].approved_by_agent, "a2");
    assert_eq!(rows[0].approved_at, 105);
}

#[tokio::test]
async fn an_apt_row_becomes_deb_and_apt_never_downgrades_it() {
    let s = PackagesMem::new();
    s.approve("u1", "a1", &["tool".to_owned()]).await.unwrap();
    assert_eq!(
        s.approved("u1").await.unwrap()[0].source,
        PackageSource::Apt
    );
    assert_eq!(s.approved("u1").await.unwrap()[0].deb, None);

    let e = entry("1.0", SHA_A);
    s.approve_deb("u1", "a1", &e).await.unwrap();
    s.approve("u1", "a2", &["tool".to_owned()]).await.unwrap();
    let rows = s.approved("u1").await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].source, PackageSource::Deb);
    assert_eq!(rows[0].deb, Some(local(&e)));
}

#[tokio::test]
async fn deb_rows_are_per_user_and_forget_removes_them() {
    let s = PackagesMem::new();
    s.approve_deb("u1", "a1", &entry("1.0", SHA_A))
        .await
        .unwrap();
    assert_eq!(s.approved("u2").await.unwrap(), Vec::new());
    assert!(!s.forget("u2", "tool").await.unwrap());
    assert!(s.forget("u1", "tool").await.unwrap());
    assert_eq!(s.approved("u1").await.unwrap(), Vec::new());
}

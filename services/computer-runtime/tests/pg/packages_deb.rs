//! Local-deb approvals against Postgres (migration 0135): a deb row replaces any row of the same
//! name, an apt approval never downgrades it, the CHECKs refuse malformed deb columns, rows stay
//! per user, and the migration applies twice.

use computer_runtime::packages::{DebEntry, LocalDeb, PackageSource, PackageStore};

use crate::common::pg::{env, seed, ulid};

const MIGRATION: &str =
    include_str!("../../../../db/migrations/0135_approved_package_local_deb.sql");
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
async fn approve_deb_inserts_and_a_newer_deb_replaces_it() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let other_agent = ulid();
    let new = entry("2.0", SHA_B);
    e.store
        .approve_deb(&user, &agent, &entry("1.0", SHA_A))
        .await
        .unwrap();
    e.store
        .approve_deb(&user, &other_agent, &new)
        .await
        .unwrap();

    let rows = e.store.approved(&user).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].source, PackageSource::Deb);
    assert_eq!(rows[0].deb, Some(local(&new)));
    assert_eq!(rows[0].approved_by_agent, other_agent);
}

#[tokio::test]
async fn an_apt_row_becomes_deb_and_apt_does_not_downgrade_it() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let name = vec!["tool".to_owned()];
    e.store.approve(&user, &agent, &name).await.unwrap();
    let apt = e.store.approved(&user).await.unwrap();
    assert_eq!((apt[0].source, &apt[0].deb), (PackageSource::Apt, &None));

    let deb = entry("1.0", SHA_A);
    e.store.approve_deb(&user, &agent, &deb).await.unwrap();
    e.store.approve(&user, &agent, &name).await.unwrap();
    let rows = e.store.approved(&user).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].source, &rows[0].deb),
        (PackageSource::Deb, &Some(local(&deb)))
    );

    assert!(e.store.forget(&user, "tool").await.unwrap());
    assert_eq!(e.store.approved(&user).await.unwrap(), Vec::new());
}

#[tokio::test]
async fn checks_refuse_a_relative_path_and_a_bad_sha() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let relative = DebEntry {
        path: "user/tool.deb".into(),
        ..entry("1.0", SHA_A)
    };
    assert!(e.store.approve_deb(&user, &agent, &relative).await.is_err());
    let bad_sha = entry("1.0", &SHA_A.to_uppercase());
    assert!(e.store.approve_deb(&user, &agent, &bad_sha).await.is_err());
    assert_eq!(e.store.approved(&user).await.unwrap(), Vec::new());
}

#[tokio::test]
async fn deb_rows_are_invisible_to_other_users() {
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other, _) = seed(&e.admin).await;
    e.store
        .approve_deb(&user, &agent, &entry("1.0", SHA_A))
        .await
        .unwrap();
    assert_eq!(e.store.approved(&other).await.unwrap(), Vec::new());
    assert!(!e.store.forget(&other, "tool").await.unwrap());
    assert_eq!(e.store.approved(&user).await.unwrap().len(), 1);
}

#[tokio::test]
async fn the_migration_applies_twice() {
    let Some(e) = env().await else { return };
    sqlx::raw_sql(MIGRATION).execute(&e.admin).await.unwrap();
    sqlx::raw_sql(MIGRATION).execute(&e.admin).await.unwrap();
}

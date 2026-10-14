//! Vault store tests against a fake local Vault.

use crate::credentials::{CredError, CredentialStore, VaultStore};
use crate::test_util::{fake_server, http_response};

const SECRET_JSON: &str = r#"{"data":{"data":{"header":"Authorization","value":"Bearer s3"}}}"#;

fn vault_reply(req: &str) -> String {
    let line = req.lines().next().unwrap_or_default();
    if line.contains("/users/u1/creds/h1 ") {
        http_response("200 OK", "", SECRET_JSON)
    } else if line.contains("/creds/boom ") {
        http_response("500 Internal Server Error", "", "{}")
    } else {
        http_response("404 Not Found", "", "{}")
    }
}

async fn store() -> (VaultStore, crate::test_util::Log) {
    let (addr, log) = fake_server(vault_reply).await;
    let store = VaultStore::new(&format!("http://{addr}/"), "vt-secret".into()).unwrap();
    (store, log)
}

#[tokio::test]
async fn resolves_and_sends_vault_token() {
    let (store, log) = store().await;
    let cred = store.resolve("u1", "h1").await.unwrap();
    assert_eq!(cred.header, "Authorization");
    assert_eq!(cred.value, "Bearer s3");
    let req = log.lock().unwrap()[0].to_ascii_lowercase();
    assert!(req.starts_with("get /v1/secret/data/users/u1/creds/h1 "));
    assert!(req.contains("x-vault-token: vt-secret"));
}

#[tokio::test]
async fn error_mapping_table() {
    let (store, _log) = store().await;
    let cases = [
        ("u2", "h1", CredError::NotOwned),
        ("u1", "boom", CredError::Unavailable),
        ("u1", "../x", CredError::NotOwned),
        ("u1/..", "h1", CredError::NotOwned),
        ("", "h1", CredError::NotOwned),
    ];
    for (uid, handle, want) in cases {
        let got = store.resolve(uid, handle).await.unwrap_err();
        assert_eq!(got, want, "{uid} {handle}");
    }
}

#[tokio::test]
async fn invalid_segments_never_reach_vault() {
    let (store, log) = store().await;
    let _ = store.resolve("u1", "a/b").await;
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn dotted_handle_allowed_but_dot_segments_rejected() {
    let (store, log) = store().await;
    let got = store.resolve("u1", "github.com").await.unwrap_err();
    assert_eq!(got, CredError::NotOwned);
    assert_eq!(log.lock().unwrap().len(), 1);
    for h in ["..", ".", ""] {
        assert_eq!(
            store.resolve("u1", h).await.unwrap_err(),
            CredError::NotOwned
        );
    }
    assert_eq!(log.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn unreachable_vault_fails_closed() {
    let store = VaultStore::new("http://127.0.0.1:1", "t".into()).unwrap();
    let got = store.resolve("u1", "h1").await.unwrap_err();
    assert_eq!(got, CredError::Unavailable);
}

#[test]
fn debug_output_hides_secrets() {
    let store = VaultStore::new("http://v", "vt-secret".into()).unwrap();
    assert!(!format!("{store:?}").contains("vt-secret"));
    let cred = crate::credentials::Credential {
        header: "Authorization".into(),
        value: "Bearer s3".into(),
    };
    assert!(!format!("{cred:?}").contains("s3"));
}

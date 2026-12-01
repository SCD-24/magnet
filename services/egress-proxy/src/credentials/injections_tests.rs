//! Decoding of multi-header (`injections`) records from a fake local Vault.

use serde_json::{json, Value};

use crate::credentials::{CredError, CredentialRecord, CredentialStore, VaultStore};
use crate::test_util::{fake_server, http_response};

/// `resolve_record` over a Vault whose one record is `data`.
async fn decode(data: Value) -> Result<CredentialRecord, CredError> {
    let body = json!({ "data": { "data": data } }).to_string();
    let (addr, _log) = fake_server(move |_| http_response("200 OK", "", &body)).await;
    let store = VaultStore::new(&format!("http://{addr}"), "vt-secret".into()).unwrap();
    store.resolve_record("u1", "user.multi").await
}

fn entry(name: &str, value: &str, secret: bool) -> Value {
    json!({ "in": "header", "name": name, "value": value, "secret": secret })
}

fn key() -> Value {
    entry("X-Api-Key", "key-value", true)
}

/// The record's headers as `(name, value, secret)`, the primary one first.
fn headers(record: &CredentialRecord) -> Vec<(&str, &str, bool)> {
    let first = (&record.cred, true);
    let rest = record.extra.iter().map(|i| (&i.cred, i.secret));
    let all = std::iter::once(first).chain(rest);
    all.map(|(c, s)| (c.header.as_str(), c.value.as_str(), s))
        .collect()
}

#[tokio::test]
async fn two_headers_decode_with_a_secret_one_first() {
    let app = entry("X-App-Id", "app-value", false);
    let data = json!({ "injections": [app, key()], "host": "api.test" });
    let record = decode(data).await.unwrap();
    let want = [
        ("X-Api-Key", "key-value", true),
        ("X-App-Id", "app-value", false),
    ];
    assert_eq!(headers(&record), want);
    assert_eq!(record.host.as_deref(), Some("api.test"));
}

#[tokio::test]
async fn four_headers_all_decode_without_a_host() {
    let entries = [
        key(),
        entry("X-Api-Secret", "s", true),
        entry("X-App-Id", "a", false),
        entry("Authorization", "Bearer t", true),
    ];
    let record = decode(json!({ "injections": entries })).await.unwrap();
    let want = [
        ("X-Api-Key", "key-value", true),
        ("X-Api-Secret", "s", true),
        ("X-App-Id", "a", false),
        ("Authorization", "Bearer t", true),
    ];
    assert_eq!(headers(&record), want);
    assert_eq!(record.host, None);
}

#[tokio::test]
async fn old_shape_has_no_extra_headers() {
    let data = json!({ "header": "Authorization", "value": "Bearer s3" });
    let record = decode(data).await.unwrap();
    assert!(record.extra.is_empty());
}

/// A valid second entry with `field` set to `v`.
fn with(field: &str, v: Value) -> Value {
    let mut bad = entry("X-Other", "v", true);
    bad[field] = v;
    bad
}

/// Second entries that are incomplete or badly typed, labelled by the fault.
fn malformed_entries() -> Vec<(&'static str, Value)> {
    let without = |field: &str| {
        let mut bad = entry("X-Other", "v", true);
        bad.as_object_mut().unwrap().remove(field);
        bad
    };
    vec![
        ("no in", without("in")),
        ("no name", without("name")),
        ("no value", without("value")),
        ("no secret", without("secret")),
        ("secret not bool", with("secret", json!("true"))),
    ]
}

/// Complete second entries that may not be injected.
fn refused_entries() -> Vec<(&'static str, Value)> {
    vec![
        ("in query", with("in", json!("query"))),
        ("in wrong case", with("in", json!("Header"))),
        ("empty name", with("name", json!(""))),
        ("invalid name", with("name", json!("X Other"))),
        ("blocked name", with("name", json!("HoSt"))),
        ("blocked prefix", with("name", json!("Proxy-Auth"))),
        ("duplicate name", with("name", json!("x-API-key"))),
        ("empty value", with("value", json!(""))),
        ("invalid value", with("value", json!("a\r\nX-Evil: 1"))),
    ]
}

/// A valid two-entry list.
fn two() -> Value {
    json!([key(), entry("X-Other", "v", true)])
}

/// Records not holding exactly one shape, or pinned to a blank host.
fn bad_shapes() -> Vec<(&'static str, Value)> {
    let with = |field: &str| {
        let mut data = json!({ "injections": two() });
        data[field] = json!("v");
        data
    };
    let mut both = with("header");
    both["value"] = json!("v");
    vec![
        ("no shape", json!({ "host": "api.test" })),
        ("both shapes", both),
        ("injections and header", with("header")),
        ("injections and value", with("value")),
        ("blank host", json!({ "injections": two(), "host": "" })),
    ]
}

/// Records whose `injections` list is wrong as a whole.
fn bad_lists() -> Vec<(&'static str, Value)> {
    let list = |l: Value| json!({ "injections": l });
    let five: Vec<Value> = (0..5)
        .map(|n| entry(&format!("X-{n}"), "v", true))
        .collect();
    let public = [entry("X-A", "v", false), entry("X-B", "v", false)];
    vec![
        ("no entries", list(json!([]))),
        ("one entry", list(json!([key()]))),
        ("five entries", list(json!(five))),
        ("not a list", list(key())),
        ("no secret entry", list(json!(public))),
    ]
}

#[tokio::test]
async fn every_reject_rule_is_unavailable() {
    let seconds = malformed_entries().into_iter().chain(refused_entries());
    let entries = seconds.map(|(label, bad)| (label, json!({ "injections": [key(), bad] })));
    for (label, data) in entries.chain(bad_shapes()).chain(bad_lists()) {
        let got = decode(data).await.map(|_| ());
        assert_eq!(got, Err(CredError::Unavailable), "{label}");
    }
}

#[tokio::test]
async fn debug_hides_every_value() {
    let app = entry("X-App-Id", "app-value", false);
    let data = json!({ "injections": [key(), app] });
    let text = format!("{:?}", decode(data).await.unwrap());
    assert!(text.contains("X-App-Id"), "{text}");
    assert!(
        !text.contains("key-value") && !text.contains("app-value"),
        "{text}"
    );
}

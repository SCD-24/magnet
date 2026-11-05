use super::*;
use crate::settings::{Change, SettingsStore};

/// Saves `AGENT`'s computer settings.
async fn configure(e: &Env, isolated: bool, shared_enabled: bool) {
    let change = Change {
        isolated,
        shared_enabled,
        expected_version: 0,
        ..Change::default()
    };
    e.settings.save(USER, AGENT, &change, T0).await.unwrap();
}

fn seed(e: &Env) {
    e.objects.insert("k0", b"root text", "text/plain");
    e.files.insert(USER, "test-upload.txt", "k0", 9);
    e.files
        .insert(USER, &format!("agents/{AGENT}/a.txt"), "k0", 9);
}

#[tokio::test]
async fn isolated_agent_without_shared_access_cannot_use_the_shared_root() {
    let e = env();
    seed(&e);
    configure(&e, true, false).await;
    for (tool, args) in [
        ("read", json!({"path": "/test-upload.txt"})),
        ("list", json!({"prefix": "/"})),
    ] {
        let got = e.call(tool, args).await;
        assert_eq!(got, json!({"error": PATH_OUTSIDE}), "{tool}");
    }
    let own = e.call("read", json!({"path": "a.txt"})).await;
    assert_eq!(own["text"], "root text", "own folder stays readable");
    let listed = e.call("list", json!({})).await;
    assert_eq!(listed["files"][0]["path"], "a.txt");
}

#[tokio::test]
async fn shared_root_is_open_to_shared_vm_and_isolated_with_shared_files() {
    for (isolated, shared_enabled) in [(false, false), (true, true)] {
        let e = env();
        seed(&e);
        configure(&e, isolated, shared_enabled).await;
        let read = e.call("read", json!({"path": "/test-upload.txt"})).await;
        assert_eq!(read["text"], "root text", "{isolated} {shared_enabled}");
        let all = e.call("list", json!({"prefix": "/"})).await;
        assert_eq!(all["files"].as_array().unwrap().len(), 2);
    }
}

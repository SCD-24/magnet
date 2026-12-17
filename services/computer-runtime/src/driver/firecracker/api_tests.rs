//! Tests of `api.rs` against a `UnixListener` standing in for Firecracker.

use tokio::net::UnixListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use super::*;
use crate::driver::DriverErrorKind;

/// Serves one connection: captures the request (head + Content-Length body) into the
/// receiver, answers `reply` (or nothing when `None`) and, like Firecracker, keeps the
/// connection open until the task is aborted.
fn serve_once(
    listener: UnixListener,
    reply: Option<String>,
) -> (JoinHandle<()>, oneshot::Receiver<String>) {
    let (tx, rx) = oneshot::channel();
    let task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = Vec::new();
        loop {
            let text = String::from_utf8_lossy(&buf).into_owned();
            if let Some(i) = text.find("\r\n\r\n") {
                let len = text[..i]
                    .lines()
                    .find_map(|l| l.strip_prefix("Content-Length: "))
                    .map_or(0, |v| v.parse::<usize>().unwrap());
                if buf.len() >= i + 4 + len {
                    break;
                }
            }
            let mut chunk = [0u8; 1024];
            let n = stream.read(&mut chunk).await.unwrap();
            assert_ne!(n, 0, "client closed early");
            buf.extend_from_slice(&chunk[..n]);
        }
        let _ = tx.send(String::from_utf8(buf).unwrap());
        if let Some(r) = reply {
            stream.write_all(r.as_bytes()).await.unwrap();
        }
        std::future::pending::<()>().await;
    });
    (task, rx)
}

fn setup() -> (tempfile::TempDir, UnixListener, ApiClient) {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("api.sock");
    let listener = UnixListener::bind(&sock).unwrap();
    (dir, listener, ApiClient::new(sock, Duration::from_secs(5)))
}

#[tokio::test]
async fn a_put_sends_framed_json_and_accepts_204() {
    let (_dir, listener, client) = setup();
    let (server, req) = serve_once(listener, Some("HTTP/1.1 204 No Content\r\n\r\n".into()));
    client.machine_config(2, 2048).await.unwrap();
    server.abort();
    let req = req.await.unwrap();
    let (head, body) = req.split_once("\r\n\r\n").unwrap();
    assert!(
        head.starts_with("PUT /machine-config HTTP/1.1\r\n"),
        "{head}"
    );
    assert!(
        head.contains(&format!("Content-Length: {}", body.len())),
        "{head}"
    );
    let sent: Value = serde_json::from_str(body).unwrap();
    assert_eq!(sent, json!({ "vcpu_count": 2, "mem_size_mib": 2048 }));
}

#[tokio::test]
async fn a_get_returns_the_json_body_without_waiting_for_eof() {
    let (_dir, listener, client) = setup();
    let body = r#"{"state":"Running"}"#;
    let reply = format!(
        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    );
    let (server, _) = serve_once(listener, Some(reply));
    let got = client.get("/").await.unwrap();
    assert_eq!(got, json!({ "state": "Running" }));
    server.abort();
}

#[tokio::test]
async fn an_error_status_carries_the_fault_message() {
    let (_dir, listener, client) = setup();
    let fault = r#"{"fault_message":"Invalid state"}"#;
    let reply = format!(
        "HTTP/1.1 400 Bad Request\r\nContent-Length: {}\r\n\r\n{fault}",
        fault.len()
    );
    let (server, req) = serve_once(listener, Some(reply));
    let err = client.set_paused(true).await.unwrap_err();
    assert!(
        err.message().contains("PATCH /vm: 400 Invalid state"),
        "{err}"
    );
    server.abort();
    let req = req.await.unwrap();
    assert!(req.ends_with(r#"{"state":"Paused"}"#), "{req}");
}

#[tokio::test]
async fn snapshot_load_uses_a_file_memory_backend() {
    let (_dir, listener, client) = setup();
    let (server, req) = serve_once(listener, Some("HTTP/1.1 204 No Content\r\n\r\n".into()));
    client
        .snapshot_load(
            Path::new("/snapshot/vmstate"),
            Path::new("/snapshot/mem"),
            true,
        )
        .await
        .unwrap();
    server.abort();
    let req = req.await.unwrap();
    let body: Value = serde_json::from_str(req.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(
        body,
        json!({
            "snapshot_path": "/snapshot/vmstate",
            "mem_backend": { "backend_type": "File", "backend_path": "/snapshot/mem" },
            "resume_vm": true,
        })
    );
}

/// Only a 4xx reply to `PUT /snapshot/load` says the snapshot itself is refused; a 5xx reply, a
/// silent server and a missing socket say nothing about it and stay plain failures.
#[tokio::test(start_paused = true)]
async fn only_a_4xx_reply_to_a_snapshot_load_marks_the_snapshot_unusable() {
    let fault = r#"{"fault_message":"Cannot deserialize"}"#;
    let reply = |status: &str| {
        Some(format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\n\r\n{fault}",
            fault.len()
        ))
    };
    for (reply, kind) in [
        (
            reply("400 Bad Request"),
            DriverErrorKind::SnapshotUnusable(ColdBootReason::SnapshotRejected),
        ),
        (
            reply("404 Not Found"),
            DriverErrorKind::SnapshotUnusable(ColdBootReason::SnapshotRejected),
        ),
        (reply("500 Internal Server Error"), DriverErrorKind::Failed),
        (reply("503 Service Unavailable"), DriverErrorKind::Failed),
        (None, DriverErrorKind::Failed),
    ] {
        let (_dir, listener, client) = setup();
        let (server, _) = serve_once(listener, reply.clone());
        let err = client
            .snapshot_load(Path::new("/s/vmstate"), Path::new("/s/mem"), false)
            .await
            .unwrap_err();
        assert_eq!(err.kind(), kind, "{reply:?}: {err}");
        assert!(err.message().contains("PUT /snapshot/load"), "{err}");
        server.abort();
    }
    let dir = tempfile::tempdir().unwrap();
    let client = ApiClient::new(dir.path().join("none.sock"), Duration::from_secs(1));
    let err = client
        .snapshot_load(Path::new("/s/vmstate"), Path::new("/s/mem"), false)
        .await
        .unwrap_err();
    assert_eq!(err.kind(), DriverErrorKind::Failed, "{err}");
}

/// Other requests keep their error as a plain failure, whatever the status.
#[tokio::test]
async fn a_4xx_reply_to_any_other_request_is_a_plain_failure() {
    let (_dir, listener, client) = setup();
    let fault = r#"{"fault_message":"Invalid state"}"#;
    let reply = format!(
        "HTTP/1.1 400 Bad Request\r\nContent-Length: {}\r\n\r\n{fault}",
        fault.len()
    );
    let (server, _) = serve_once(listener, Some(reply));
    let err = client.set_paused(false).await.unwrap_err();
    assert_eq!(err.kind(), DriverErrorKind::Failed);
    server.abort();
}

#[tokio::test(start_paused = true)]
async fn a_silent_server_times_out() {
    let (_dir, listener, client) = setup();
    let (server, _) = serve_once(listener, None);
    let err = client.instance_start().await.unwrap_err();
    assert!(err.message().contains("timed out"), "{err}");
    server.abort();
}

#[tokio::test]
async fn a_missing_socket_and_a_garbled_reply_are_errors() {
    let (dir, listener, client) = setup();
    let missing = ApiClient::new(dir.path().join("nope.sock"), Duration::from_secs(5));
    assert!(missing.get("/").await.is_err());
    let (server, _) = serve_once(listener, Some("garbage\r\n\r\n".into()));
    let err = client.put("/actions", &json!({})).await.unwrap_err();
    assert!(err.message().contains("malformed status line"), "{err}");
    server.abort();
}

#[test]
fn heads_parse_status_and_length() {
    assert_eq!(
        parse_head("HTTP/1.1 204 No Content\r\n\r\n").unwrap(),
        (204, 0)
    );
    assert_eq!(
        parse_head("HTTP/1.1 200 OK\r\nCONTENT-LENGTH: 12\r\n\r\n").unwrap(),
        (200, 12)
    );
    assert!(parse_head("HTTP/1.1 200 OK\r\nContent-Length: x\r\n\r\n").is_err());
    assert!(parse_head("SSH-2.0 hello\r\n\r\n").is_err());
}

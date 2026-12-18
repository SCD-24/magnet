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

/// The classifier alone (no socket): a 4xx is a verdict on the snapshot only for a vmstate text of
/// Firecracker v1.17.0; a host fault with the same 400 status, an unknown text and a body without
/// one are not. Re-check [`REJECTED_SNAPSHOT`] against the new `persist.rs` and `snapshot/mod.rs`
/// when the pinned Firecracker version changes.
#[test]
fn only_a_vmstate_fault_text_is_a_verdict_on_the_snapshot() {
    let reply = |status: u16, message: &str| Response {
        status,
        body: json!({ "fault_message": message }),
    };
    let load = "Load snapshot error: Failed to restore from snapshot: ";
    let state = "Failed to get snapshot state from file: Failed to load snapshot state from file: ";
    for rejected in [
        format!("{load}{state}CRC64 validation failed"),
        format!("{load}{state}Invalid data version: 9.0.0"),
        format!("{load}{state}Magic value does not match arch: 7"),
        format!("{load}{state}An error occurred during bitcode serialization: eof"),
        format!("{load}{state}Snapshot size exceeds limit of 10000000 bytes"),
        format!("{load}Invalid snapshot state: No memory region defined."),
    ] {
        assert!(rejects_snapshot(&reply(400, &rejected)), "{rejected}");
    }
    for host_fault in [
        "Failed to load guest memory: Error creating guest memory from file: Failed to load guest memory: Permission denied (os error 13)",
        "Failed to build microVM from snapshot: Could not access KVM: Too many open files",
        "Failed to get snapshot state from file: Failed to load snapshot state from file: IO Error: Input/output error (os error 5)",
        "Failed to get snapshot state from file: Failed to open snapshot file: Permission denied (os error 13)",
        "Failed to resume microVM: something",
        "something new",
        "",
    ] {
        let message = format!("{load}{host_fault}");
        assert!(!rejects_snapshot(&reply(400, &message)), "{message}");
    }
    let crc = format!("{load}{state}CRC64 validation failed");
    assert!(
        !rejects_snapshot(&reply(500, &crc)),
        "a 5xx is never a verdict"
    );
    for body in [json!({}), Value::Null, json!({ "fault_message": 7 })] {
        assert!(!rejects_snapshot(&Response { status: 400, body }));
    }
}

/// Firecracker v1.17.0 answers 400 to every failed load. Only a `fault_message` that names a
/// damaged or incompatible vmstate file marks the snapshot unusable; a host fault, a message
/// this build does not know, a body without one, a 5xx reply, a silent server and a missing
/// socket say nothing about the snapshot and stay plain failures.
#[tokio::test(start_paused = true)]
async fn only_a_known_snapshot_fault_marks_the_snapshot_unusable() {
    let rejected = DriverErrorKind::SnapshotUnusable(ColdBootReason::SnapshotRejected);
    let load = "Load snapshot error: Failed to restore from snapshot: ";
    let state = "Failed to get snapshot state from file: Failed to load snapshot state from file: ";
    let reply = |status: &str, body: String| {
        Some(format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        ))
    };
    let fault = |status: &str, message: String| {
        reply(status, json!({ "fault_message": message }).to_string())
    };
    for (reply, kind) in [
        (fault("400 Bad Request", format!("{load}{state}CRC64 validation failed")), rejected),
        (
            fault("400 Bad Request", format!("{load}{state}Invalid data version: 9.0.0")),
            rejected,
        ),
        (
            fault("400 Bad Request", format!("{load}{state}Magic value does not match arch: 7")),
            rejected,
        ),
        (
            fault(
                "400 Bad Request",
                format!("{load}{state}An error occurred during bitcode serialization: eof"),
            ),
            rejected,
        ),
        (
            fault(
                "400 Bad Request",
                format!("{load}{state}Snapshot size exceeds limit of 10485760 bytes"),
            ),
            rejected,
        ),
        (
            fault("400 Bad Request", format!("{load}Invalid snapshot state: No memory region defined.")),
            rejected,
        ),
        // Host faults Firecracker also answers with 400.
        (
            fault(
                "400 Bad Request",
                format!(
                    "{load}Failed to load guest memory: Error creating guest memory from file: \
                     Failed to load guest memory: Permission denied (os error 13)"
                ),
            ),
            DriverErrorKind::Failed,
        ),
        (
            fault(
                "400 Bad Request",
                format!("{load}Failed to build microVM from snapshot: Could not access KVM: Too many open files"),
            ),
            DriverErrorKind::Failed,
        ),
        (
            fault("400 Bad Request", format!("{load}{state}IO Error: Permission denied (os error 13)")),
            DriverErrorKind::Failed,
        ),
        (
            fault("400 Bad Request", format!("{load}Failed to get snapshot state from file: Failed to open snapshot file: No such file or directory")),
            DriverErrorKind::Failed,
        ),
        (fault("400 Bad Request", "something new".into()), DriverErrorKind::Failed),
        (reply("400 Bad Request", "{}".into()), DriverErrorKind::Failed),
        (reply("400 Bad Request", "not json".into()), DriverErrorKind::Failed),
        (
            fault("404 Not Found", format!("{load}{state}CRC64 validation failed")),
            rejected,
        ),
        (
            fault("500 Internal Server Error", format!("{load}{state}CRC64 validation failed")),
            DriverErrorKind::Failed,
        ),
        (fault("503 Service Unavailable", "busy".into()), DriverErrorKind::Failed),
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

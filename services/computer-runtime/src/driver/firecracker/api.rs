//! Minimal HTTP/1.1 client for the Firecracker API socket: one request per connection, JSON
//! bodies, `Content-Length` framing.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

use crate::driver::{ColdBootReason, DriverError};

/// Largest accepted response head.
const MAX_HEAD: usize = 16 * 1024;
/// Largest accepted response body.
const MAX_BODY: usize = 1024 * 1024;

/// A parsed API response.
#[derive(Debug, Clone, PartialEq)]
pub struct Response {
    /// HTTP status code.
    pub status: u16,
    /// JSON body; `Value::Null` when empty.
    pub body: Value,
}

/// Talks to one Firecracker process through its API socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiClient {
    socket: PathBuf,
    timeout: Duration,
}

impl ApiClient {
    /// A client for the API socket at `socket` whose requests each time out after `timeout`.
    #[must_use]
    pub fn new(socket: PathBuf, timeout: Duration) -> Self {
        Self { socket, timeout }
    }

    /// The host path of the API socket.
    #[must_use]
    pub fn socket(&self) -> &Path {
        &self.socket
    }

    /// Sends one request. Any non-2xx status is an error carrying Firecracker's
    /// `fault_message`.
    pub async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Response, DriverError> {
        let what = format!("firecracker {method} {path}");
        let resp = self.send(&what, method, path, body).await?;
        if (200..300).contains(&resp.status) {
            return Ok(resp);
        }
        Err(DriverError::new(status_error(&what, &resp)))
    }

    /// Sends one request and returns the reply whatever its status; an error only when no reply
    /// came (a timeout, a socket error, a garbled reply).
    async fn send(
        &self,
        what: &str,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Response, DriverError> {
        tokio::time::timeout(self.timeout, self.exchange(method, path, body))
            .await
            .map_err(|_| DriverError::new(format!("{what}: timed out after {:?}", self.timeout)))?
            .map_err(|e| DriverError::new(format!("{what}: {e}")))
    }

    /// `GET path`, returning the JSON body.
    pub async fn get(&self, path: &str) -> Result<Value, DriverError> {
        Ok(self.request("GET", path, None).await?.body)
    }

    /// `PUT path` with a JSON body.
    pub async fn put(&self, path: &str, body: &Value) -> Result<(), DriverError> {
        self.request("PUT", path, Some(body)).await.map(drop)
    }

    /// `PATCH path` with a JSON body.
    pub async fn patch(&self, path: &str, body: &Value) -> Result<(), DriverError> {
        self.request("PATCH", path, Some(body)).await.map(drop)
    }

    /// `PUT /boot-source`.
    pub async fn boot_source(&self, kernel: &Path, boot_args: &str) -> Result<(), DriverError> {
        let body = json!({ "kernel_image_path": kernel, "boot_args": boot_args });
        self.put("/boot-source", &body).await
    }

    /// `PUT /drives/{id}`: a virtio block device, read-only when `read_only`.
    pub async fn drive(
        &self,
        id: &str,
        path: &Path,
        is_root: bool,
        read_only: bool,
    ) -> Result<(), DriverError> {
        let body = json!({
            "drive_id": id,
            "path_on_host": path,
            "is_root_device": is_root,
            "is_read_only": read_only,
        });
        self.put(&format!("/drives/{id}"), &body).await
    }

    /// `PUT /machine-config`.
    pub async fn machine_config(&self, vcpus: u8, mem_mib: u32) -> Result<(), DriverError> {
        let body = json!({ "vcpu_count": vcpus, "mem_size_mib": mem_mib });
        self.put("/machine-config", &body).await
    }

    /// `PUT /vsock`.
    pub async fn vsock(&self, guest_cid: u32, uds_path: &Path) -> Result<(), DriverError> {
        let body = json!({ "guest_cid": guest_cid, "uds_path": uds_path });
        self.put("/vsock", &body).await
    }

    /// `PUT /actions` `InstanceStart`: boots the configured VM.
    pub async fn instance_start(&self) -> Result<(), DriverError> {
        self.put("/actions", &json!({ "action_type": "InstanceStart" }))
            .await
    }

    /// `PATCH /vm`: pauses (`paused`) or resumes the guest.
    pub async fn set_paused(&self, paused: bool) -> Result<(), DriverError> {
        let state = if paused { "Paused" } else { "Resumed" };
        self.patch("/vm", &json!({ "state": state })).await
    }

    /// `PUT /snapshot/create`: a full snapshot of the paused VM.
    pub async fn snapshot_create(&self, vmstate: &Path, mem: &Path) -> Result<(), DriverError> {
        let body = json!({
            "snapshot_type": "Full",
            "snapshot_path": vmstate,
            "mem_file_path": mem,
        });
        self.put("/snapshot/create", &body).await
    }

    /// `PUT /snapshot/load` from a memory file, resuming the guest when `resume_vm`.
    ///
    /// Firecracker answers 400 to every failed load, host faults (a memory file it cannot open,
    /// no KVM, out of memory) included, so the status says nothing. Only a `fault_message` that
    /// names a damaged or incompatible state file ([`rejects_snapshot`]) is a
    /// [`DriverErrorKind::SnapshotUnusable`](crate::driver::DriverErrorKind) error with reason
    /// [`ColdBootReason::SnapshotRejected`]. Any other reply, a message this build does not
    /// know, a timeout and a socket error stay plain failures, so the snapshot is kept.
    pub async fn snapshot_load(
        &self,
        vmstate: &Path,
        mem: &Path,
        resume_vm: bool,
    ) -> Result<(), DriverError> {
        let body = json!({
            "snapshot_path": vmstate,
            "mem_backend": { "backend_type": "File", "backend_path": mem },
            "resume_vm": resume_vm,
        });
        let what = "firecracker PUT /snapshot/load";
        let resp = self
            .send(what, "PUT", "/snapshot/load", Some(&body))
            .await?;
        match resp.status {
            200..=299 => Ok(()),
            400..=499 if rejects_snapshot(&resp) => Err(DriverError::snapshot_unusable(
                ColdBootReason::SnapshotRejected,
                status_error(what, &resp),
            )),
            _ => Err(DriverError::new(status_error(what, &resp))),
        }
    }

    async fn exchange(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> std::io::Result<Response> {
        let mut stream = UnixStream::connect(&self.socket).await?;
        stream.write_all(&encode(method, path, body)).await?;
        read_response(&mut stream).await
    }
}

/// What Firecracker v1.17.0 (`deploy/agent-vm/firecracker/README.md`) puts in the
/// `fault_message` of a failed `PUT /snapshot/load` when the vmstate file itself is bad: the
/// `SnapshotError` cases of `Snapshot::load` (checksum, format version, magic, undecodable or
/// oversized data) and the sanity check of the decoded state. `Failed to open snapshot file`,
/// `IO Error`, guest memory, KVM, vCPU, device and seccomp failures are host faults and are not
/// listed on purpose.
const REJECTED_SNAPSHOT: [&str; 6] = [
    "Failed to load snapshot state from file: CRC64 validation failed",
    "Failed to load snapshot state from file: Invalid data version",
    "Failed to load snapshot state from file: Magic value does not match arch",
    "Failed to load snapshot state from file: An error occurred during bitcode serialization",
    "Failed to load snapshot state from file: Snapshot size exceeds limit",
    "Failed to restore from snapshot: Invalid snapshot state:",
];

/// Whether the reply to `PUT /snapshot/load` says the snapshot's state file is damaged or
/// incompatible: a 4xx whose `fault_message` contains a [`REJECTED_SNAPSHOT`] text. A message
/// that is missing or unknown is not a verdict on the snapshot.
fn rejects_snapshot(resp: &Response) -> bool {
    (400..=499).contains(&resp.status)
        && resp
            .body
            .get("fault_message")
            .and_then(Value::as_str)
            .is_some_and(|m| REJECTED_SNAPSHOT.iter().any(|known| m.contains(known)))
}

/// `what: <status> <fault message>` of a non-2xx reply.
fn status_error(what: &str, resp: &Response) -> String {
    let fault = resp
        .body
        .get("fault_message")
        .and_then(Value::as_str)
        .map_or_else(|| resp.body.to_string(), str::to_string);
    format!("{what}: {} {fault}", resp.status)
}

fn encode(method: &str, path: &str, body: Option<&Value>) -> Vec<u8> {
    let body = body.map_or_default(Value::to_string);
    let content_type = if body.is_empty() {
        ""
    } else {
        "Content-Type: application/json\r\n"
    };
    format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nAccept: application/json\r\n\
         {content_type}Content-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn invalid(msg: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, msg.to_string())
}

/// Reads one response: the head up to the blank line, then `Content-Length` bytes of body
/// (Firecracker keeps the connection open, so EOF is not the end of the body).
async fn read_response(stream: &mut UnixStream) -> std::io::Result<Response> {
    let mut buf = Vec::new();
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if buf.len() > MAX_HEAD {
            return Err(invalid("response head too large"));
        }
        if read_more(stream, &mut buf).await? == 0 {
            return Err(invalid("connection closed before the response head"));
        }
    };
    let head = std::str::from_utf8(&buf[..head_end]).map_err(|_| invalid("non-UTF-8 head"))?;
    let (status, len) = parse_head(head)?;
    if len > MAX_BODY {
        return Err(invalid("response body too large"));
    }
    while buf.len() < head_end + len {
        if read_more(stream, &mut buf).await? == 0 {
            return Err(invalid("connection closed inside the response body"));
        }
    }
    let raw = &buf[head_end..head_end + len];
    let body = if raw.iter().all(u8::is_ascii_whitespace) {
        Value::Null
    } else {
        serde_json::from_slice(raw)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(raw).into_owned()))
    };
    Ok(Response { status, body })
}

async fn read_more(stream: &mut UnixStream, buf: &mut Vec<u8>) -> std::io::Result<usize> {
    let mut chunk = [0u8; 4096];
    let n = stream.read(&mut chunk).await?;
    buf.extend_from_slice(&chunk[..n]);
    Ok(n)
}

/// Status code and `Content-Length` (0 when absent) of a response head.
fn parse_head(head: &str) -> std::io::Result<(u16, usize)> {
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let mut parts = status_line.split(' ');
    let status = match (parts.next(), parts.next()) {
        (Some(v), Some(code)) if v.starts_with("HTTP/1.") => code.parse::<u16>().ok(),
        _ => None,
    }
    .ok_or_else(|| invalid("malformed status line"))?;
    let mut len = 0;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                len = value
                    .trim()
                    .parse()
                    .map_err(|_| invalid("bad Content-Length"))?;
            }
        }
    }
    Ok((status, len))
}

#[cfg(test)]
#[path = "api_tests.rs"]
mod tests;

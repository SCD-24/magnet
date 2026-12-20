use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

use crate::driver::{ColdBootReason, DriverError};

const MAX_HEAD: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct Response {
    pub status: u16,
    pub body: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiClient {
    socket: PathBuf,
    timeout: Duration,
}

impl ApiClient {
    #[must_use]
    pub fn new(socket: PathBuf, timeout: Duration) -> Self {
        Self { socket, timeout }
    }

    #[must_use]
    pub fn socket(&self) -> &Path {
        &self.socket
    }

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

    pub async fn get(&self, path: &str) -> Result<Value, DriverError> {
        Ok(self.request("GET", path, None).await?.body)
    }

    pub async fn put(&self, path: &str, body: &Value) -> Result<(), DriverError> {
        self.request("PUT", path, Some(body)).await.map(drop)
    }

    pub async fn patch(&self, path: &str, body: &Value) -> Result<(), DriverError> {
        self.request("PATCH", path, Some(body)).await.map(drop)
    }

    pub async fn boot_source(&self, kernel: &Path, boot_args: &str) -> Result<(), DriverError> {
        let body = json!({ "kernel_image_path": kernel, "boot_args": boot_args });
        self.put("/boot-source", &body).await
    }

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

    pub async fn machine_config(&self, vcpus: u8, mem_mib: u32) -> Result<(), DriverError> {
        let body = json!({ "vcpu_count": vcpus, "mem_size_mib": mem_mib });
        self.put("/machine-config", &body).await
    }

    pub async fn vsock(&self, guest_cid: u32, uds_path: &Path) -> Result<(), DriverError> {
        let body = json!({ "guest_cid": guest_cid, "uds_path": uds_path });
        self.put("/vsock", &body).await
    }

    pub async fn instance_start(&self) -> Result<(), DriverError> {
        self.put("/actions", &json!({ "action_type": "InstanceStart" }))
            .await
    }

    pub async fn set_paused(&self, paused: bool) -> Result<(), DriverError> {
        let state = if paused { "Paused" } else { "Resumed" };
        self.patch("/vm", &json!({ "state": state })).await
    }

    pub async fn snapshot_create(&self, vmstate: &Path, mem: &Path) -> Result<(), DriverError> {
        let body = json!({
            "snapshot_type": "Full",
            "snapshot_path": vmstate,
            "mem_file_path": mem,
        });
        self.put("/snapshot/create", &body).await
    }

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

const REJECTED_SNAPSHOT: [&str; 6] = [
    "Failed to load snapshot state from file: CRC64 validation failed",
    "Failed to load snapshot state from file: Invalid data version",
    "Failed to load snapshot state from file: Magic value does not match arch",
    "Failed to load snapshot state from file: An error occurred during bitcode serialization",
    "Failed to load snapshot state from file: Snapshot size exceeds limit",
    "Failed to restore from snapshot: Invalid snapshot state:",
];

fn rejects_snapshot(resp: &Response) -> bool {
    (400..=499).contains(&resp.status)
        && resp
            .body
            .get("fault_message")
            .and_then(Value::as_str)
            .is_some_and(|m| REJECTED_SNAPSHOT.iter().any(|known| m.contains(known)))
}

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

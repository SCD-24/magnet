//! The object store holding file bytes, and its S3/MinIO implementation.

use async_trait::async_trait;
use sha2::{Digest, Sha256};

use crate::presign::{Presigner, S3Config};

/// The object store holding file bytes.
#[async_trait]
pub trait ObjectStore: Send + Sync {
    /// Presigned PUT URL for `key`, valid [`EXPIRES_SECS`](crate::presign::EXPIRES_SECS) from
    /// `now`, that accepts only a body of `size_bytes` bytes whose SHA-256 is `sha256` (sent as
    /// `Content-Length` and `x-amz-content-sha256`). Fails on a malformed hash or length.
    fn put_url(&self, key: &str, sha256: &str, size_bytes: i64, now: i64)
        -> Result<String, String>;
    /// Presigned GET URL for `key`.
    fn get_url(&self, key: &str, now: i64) -> String;
    /// Size of the object at `key`, `None` when it does not exist.
    async fn size(&self, key: &str, now: i64) -> Result<Option<i64>, String>;

    /// Stores `bytes` at `key` from this process (over an internal presigned URL signed for their
    /// hash and length).
    async fn put_object(
        &self,
        _key: &str,
        _bytes: Vec<u8>,
        _content_type: &str,
        _now: i64,
    ) -> Result<(), String> {
        Err("put_object is not supported".to_string())
    }

    /// The object at `key`, `None` when it does not exist; an object larger than `max_bytes`
    /// is an error.
    async fn get_object(
        &self,
        _key: &str,
        _max_bytes: usize,
        _now: i64,
    ) -> Result<Option<Vec<u8>>, String> {
        Err("get_object is not supported".to_string())
    }

    /// Removes the object at `key`; removing an absent object succeeds.
    async fn delete_object(&self, _key: &str, _now: i64) -> Result<(), String> {
        Err("delete_object is not supported".to_string())
    }

    /// [`delete_object`](Self::delete_object) that says whether a failure was a clear refusal.
    /// The default cannot tell, so every failure is [`DeleteFailure::Unclear`], the safe reading.
    async fn try_delete_object(&self, key: &str, now: i64) -> Result<(), DeleteFailure> {
        self.delete_object(key, now)
            .await
            .map_err(DeleteFailure::Unclear)
    }
}

/// How a delete that failed ended, for the sweep (#1450).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeleteFailure {
    /// The store answered and refused (a 4xx other than 408 and 429): it did not delete the
    /// object and has nothing in flight.
    Refused(String),
    /// No clear answer (timeout, reset connection, 5xx, 408, 429): the store may have carried the
    /// DELETE out, or may still do so.
    Unclear(String),
}

impl DeleteFailure {
    /// The reason, without the URL.
    #[must_use]
    pub fn message(&self) -> &str {
        match self {
            Self::Refused(m) | Self::Unclear(m) => m,
        }
    }
}

/// S3/MinIO reached over HTTP; URLs for VMs are signed for the public endpoint.
pub struct S3Objects {
    client: reqwest::Client,
    internal: Presigner,
    public: Presigner,
}

/// Longest wait for the object store on a HEAD probe.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
/// Longest wait for the object store on a server-side upload, download or delete.
const OBJECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

impl S3Objects {
    /// `None` when an endpoint is malformed.
    #[must_use]
    pub fn new(cfg: &S3Config) -> Option<Self> {
        let make = |endpoint: &str| {
            Presigner::new(
                endpoint,
                &cfg.bucket,
                &cfg.region,
                &cfg.access_key,
                &cfg.secret_key,
            )
        };
        let internal = make(&cfg.endpoint)?;
        let public = match &cfg.public_endpoint {
            Some(p) => make(p)?,
            None => internal.clone(),
        };
        let client = service_kit::http_client::builder()
            .timeout(PROBE_TIMEOUT)
            .build()
            .ok()?;
        Some(Self {
            client,
            internal,
            public,
        })
    }
}

#[async_trait]
impl ObjectStore for S3Objects {
    fn put_url(
        &self,
        key: &str,
        sha256: &str,
        size_bytes: i64,
        now: i64,
    ) -> Result<String, String> {
        self.public
            .put_url(key, sha256, size_bytes, now)
            .map_err(|e| e.to_string())
    }

    fn get_url(&self, key: &str, now: i64) -> String {
        self.public.get_url(key, now)
    }

    async fn size(&self, key: &str, now: i64) -> Result<Option<i64>, String> {
        let res = self
            .client
            .head(self.internal.head_url(key, now))
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        match res.status() {
            s if s.is_success() => Ok(res
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse().ok())),
            reqwest::StatusCode::NOT_FOUND => Ok(None),
            s => Err(format!("object store answered {s}")),
        }
    }

    async fn put_object(
        &self,
        key: &str,
        bytes: Vec<u8>,
        content_type: &str,
        now: i64,
    ) -> Result<(), String> {
        let sha256 = hex::encode(Sha256::digest(&bytes));
        let size_bytes = i64::try_from(bytes.len()).map_err(|e| e.to_string())?;
        let url = self
            .internal
            .put_url(key, &sha256, size_bytes, now)
            .map_err(|e| e.to_string())?;
        // Set explicitly: reqwest omits `Content-Length` for an empty body, but it is signed.
        let res = self
            .client
            .put(url)
            .timeout(OBJECT_TIMEOUT)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .header(reqwest::header::CONTENT_LENGTH, size_bytes)
            .header("x-amz-content-sha256", sha256)
            .body(bytes)
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(format!("object store answered {}", res.status()))
        }
    }

    async fn get_object(
        &self,
        key: &str,
        max_bytes: usize,
        now: i64,
    ) -> Result<Option<Vec<u8>>, String> {
        let mut res = self
            .client
            .get(self.internal.get_url(key, now))
            .timeout(OBJECT_TIMEOUT)
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        match res.status() {
            reqwest::StatusCode::NOT_FOUND => return Ok(None),
            s if !s.is_success() => return Err(format!("object store answered {s}")),
            _ => {}
        }
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url().to_string())? {
            if body.len() + chunk.len() > max_bytes {
                return Err("object exceeds the read limit".to_string());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Some(body))
    }

    async fn delete_object(&self, key: &str, now: i64) -> Result<(), String> {
        self.try_delete_object(key, now)
            .await
            .map_err(|e| e.message().to_string())
    }

    async fn try_delete_object(&self, key: &str, now: i64) -> Result<(), DeleteFailure> {
        let res = self
            .client
            .delete(self.internal.url("DELETE", key, now))
            .timeout(OBJECT_TIMEOUT)
            .send()
            .await
            .map_err(|e| DeleteFailure::Unclear(e.without_url().to_string()))?;
        classify_delete(res.status())
    }
}

/// What a delete's HTTP status means. A 2xx or a 404 is done. A 4xx other than 408 and 429 is a
/// clear refusal. Anything else (5xx, 408, 429, a status that is not an answer to a DELETE) leaves
/// it unclear whether the store acted on the request.
fn classify_delete(status: reqwest::StatusCode) -> Result<(), DeleteFailure> {
    if status.is_success() || status == reqwest::StatusCode::NOT_FOUND {
        return Ok(());
    }
    let reason = format!("object store answered {status}");
    let clear = status.is_client_error()
        && status != reqwest::StatusCode::REQUEST_TIMEOUT
        && status != reqwest::StatusCode::TOO_MANY_REQUESTS;
    Err(if clear {
        DeleteFailure::Refused(reason)
    } else {
        DeleteFailure::Unclear(reason)
    })
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    /// Answers one request with 200 and returns its head (lowercased) and body.
    async fn capture_one(listener: TcpListener) -> (String, Vec<u8>) {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let head_end = loop {
            let n = sock.read(&mut chunk).await.unwrap();
            assert!(n > 0, "request ended before its head");
            buf.extend_from_slice(&chunk[..n]);
            if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break i + 4;
            }
        };
        let head = String::from_utf8(buf[..head_end].to_vec())
            .unwrap()
            .to_lowercase();
        let len: usize = head
            .lines()
            .find_map(|l| l.strip_prefix("content-length: "))
            .map_or(0, |v| v.trim().parse().unwrap());
        while buf.len() < head_end + len {
            let n = sock.read(&mut chunk).await.unwrap();
            assert!(n > 0, "request ended before its body");
            buf.extend_from_slice(&chunk[..n]);
        }
        sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
            .await
            .unwrap();
        (head, buf[head_end..].to_vec())
    }

    #[test]
    fn a_delete_status_is_done_refused_or_unclear() {
        let status = |n: u16| reqwest::StatusCode::from_u16(n).unwrap();
        for done in [200, 204, 404] {
            assert_eq!(classify_delete(status(done)), Ok(()), "{done}");
        }
        for refused in [400, 401, 403, 405, 409] {
            assert!(
                matches!(
                    classify_delete(status(refused)),
                    Err(DeleteFailure::Refused(_))
                ),
                "{refused}"
            );
        }
        for unclear in [408, 429, 500, 502, 503, 504, 301, 100] {
            assert!(
                matches!(
                    classify_delete(status(unclear)),
                    Err(DeleteFailure::Unclear(_))
                ),
                "{unclear}"
            );
        }
    }

    #[tokio::test]
    async fn a_failed_request_never_puts_the_presigned_url_in_the_error() {
        // Nothing listens on port 1: every call fails to connect, and reqwest's error would
        // carry the request URL (with its signature) unless it is stripped.
        let objects = S3Objects::new(&S3Config {
            endpoint: "http://127.0.0.1:1".into(),
            public_endpoint: None,
            bucket: "bucket".into(),
            region: "us-east-1".into(),
            access_key: "ak".into(),
            secret_key: "sk".into(),
        })
        .unwrap();
        let now = 1_700_000_000;
        let errors = [
            objects.size("key", now).await.unwrap_err(),
            objects
                .put_object("key", b"x".to_vec(), "text/plain", now)
                .await
                .unwrap_err(),
            objects.get_object("key", 10, now).await.unwrap_err(),
            objects.delete_object("key", now).await.unwrap_err(),
            objects
                .try_delete_object("key", now)
                .await
                .unwrap_err()
                .message()
                .to_string(),
        ];
        for e in &errors {
            assert!(!e.contains("X-Amz") && !e.contains("x-amz"), "{e}");
            assert!(!e.contains("/bucket/key"), "{e}");
        }
    }

    #[tokio::test]
    async fn server_side_puts_send_the_signed_hash_and_length() {
        for body in [b"hello".to_vec(), Vec::new()] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            let objects = S3Objects::new(&S3Config {
                endpoint,
                public_endpoint: None,
                bucket: "b".into(),
                region: "us-east-1".into(),
                access_key: "ak".into(),
                secret_key: "sk".into(),
            })
            .unwrap();
            let server = tokio::spawn(capture_one(listener));
            objects
                .put_object("k", body.clone(), "text/plain", 1_700_000_000)
                .await
                .unwrap();
            let (head, sent) = server.await.unwrap();
            let sha = hex::encode(Sha256::digest(&body));
            assert!(head.starts_with("put /b/k?"), "{head}");
            assert!(
                head.contains("x-amz-signedheaders=content-length%3bhost%3bx-amz-content-sha256"),
                "{head}"
            );
            assert!(
                head.contains(&format!("\r\nx-amz-content-sha256: {sha}\r\n")),
                "{head}"
            );
            assert!(
                head.contains(&format!("\r\ncontent-length: {}\r\n", body.len())),
                "{head}"
            );
            assert_eq!(head.matches("content-length:").count(), 1, "{head}");
            assert!(!head.contains("transfer-encoding"), "{head}");
            assert_eq!(sent, body);
        }
    }
}

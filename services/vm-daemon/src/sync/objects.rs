//! The object store seam: moves file bytes to and from presigned URLs.

use std::time::Duration;

use async_trait::async_trait;

use super::SyncError;

/// Moves file bytes to and from presigned URLs.
#[async_trait]
pub trait ObjectStore: Send + Sync {
    /// `PUT`s `body` to `url` with its `Content-Length`; `sha256` is the lowercase hex digest
    /// of `body`, sent as `x-amz-content-sha256` when the presigned link signs that header.
    async fn upload(
        &self,
        url: &str,
        body: Vec<u8>,
        sha256: &str,
        content_type: &str,
    ) -> Result<(), SyncError>;
    /// `GET`s `url`.
    async fn download(&self, url: &str) -> Result<Vec<u8>, SyncError>;
}

/// Longest wait for a TCP connection to the object store.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Longest wait for the next bytes of a transfer, so a stalled peer fails the call.
const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// Longest a whole transfer may take.
const TOTAL_TIMEOUT: Duration = Duration::from_mins(15);

/// [`ObjectStore`] over HTTP(S).
#[derive(Debug, Clone)]
pub struct HttpObjectStore {
    client: reqwest::Client,
    total: Duration,
}

impl HttpObjectStore {
    /// A store whose client gives up on a stalled connect, read or transfer.
    #[must_use]
    pub fn new() -> Self {
        Self::with_timeouts(CONNECT_TIMEOUT, READ_TIMEOUT, TOTAL_TIMEOUT)
    }

    /// A store with the given connect, per-read and whole-request timeouts.
    ///
    /// # Panics
    /// When the TLS backend cannot initialise, as `reqwest::Client::new` does.
    #[must_use]
    pub fn with_timeouts(connect: Duration, read: Duration, total: Duration) -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(connect)
            .read_timeout(read)
            .timeout(total)
            .build()
            .expect("the HTTP client builds");
        Self { client, total }
    }
}

impl Default for HttpObjectStore {
    fn default() -> Self {
        Self::new()
    }
}

fn transfer(e: &reqwest::Error) -> SyncError {
    SyncError::Transfer(e.to_string())
}

/// Whether the presigned `url` signs `x-amz-content-sha256`. A link from an older runtime
/// signs only `host` with an unsigned payload, and the store refuses an unsigned header.
fn signs_content_sha256(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| {
        u.query_pairs().any(|(k, v)| {
            k.eq_ignore_ascii_case("X-Amz-SignedHeaders")
                && v.split(';')
                    .any(|h| h.trim().eq_ignore_ascii_case("x-amz-content-sha256"))
        })
    })
}

#[async_trait]
impl ObjectStore for HttpObjectStore {
    async fn upload(
        &self,
        url: &str,
        body: Vec<u8>,
        sha256: &str,
        content_type: &str,
    ) -> Result<(), SyncError> {
        // Set explicitly: reqwest omits `Content-Length` for an empty body, but it is signed.
        let mut req = self
            .client
            .put(url)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .header(reqwest::header::CONTENT_LENGTH, body.len());
        if signs_content_sha256(url) {
            req = req.header("x-amz-content-sha256", sha256);
        }
        let res = req.body(body).send().await.map_err(|e| transfer(&e))?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(SyncError::Store {
                status: res.status().as_u16(),
            })
        }
    }

    async fn download(&self, url: &str) -> Result<Vec<u8>, SyncError> {
        let started = std::time::Instant::now();
        let res = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|e| transfer(&e))?;
        if !res.status().is_success() {
            return Err(SyncError::Store {
                status: res.status().as_u16(),
            });
        }
        let body = res.bytes().await.map_err(|e| {
            // The store answered, so a body still arriving at the whole-transfer limit is
            // this object's failure (too large for the link), not an outage.
            if e.is_timeout() && started.elapsed() >= self.total {
                SyncError::TransferTimedOut(e.to_string())
            } else {
                transfer(&e)
            }
        })?;
        Ok(body.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};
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

    /// Uploads `body` to a local listener at `/b/k?{query}`; returns the request head and body.
    async fn upload_to(query: &str, body: &[u8]) -> (String, Vec<u8>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/b/k?{query}", listener.local_addr().unwrap());
        let server = tokio::spawn(capture_one(listener));
        let sha = hex::encode(Sha256::digest(body));
        HttpObjectStore::new()
            .upload(&url, body.to_vec(), &sha, "text/plain")
            .await
            .unwrap();
        server.await.unwrap()
    }

    #[tokio::test]
    async fn uploads_send_the_signed_hash_and_exactly_one_length() {
        let query = "X-Amz-SignedHeaders=content-length%3Bhost%3BX-Amz-Content-Sha256&sig=1";
        for body in [b"hello".to_vec(), Vec::new()] {
            let sha = hex::encode(Sha256::digest(&body));
            let (head, sent) = upload_to(query, &body).await;
            assert!(head.starts_with("put /b/k?"), "{head}");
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

    #[tokio::test]
    async fn a_link_that_signs_only_the_host_gets_no_hash_header() {
        for query in ["X-Amz-SignedHeaders=host&sig=1", "sig=1"] {
            let (head, sent) = upload_to(query, b"hello").await;
            assert!(!head.contains("x-amz-content-sha256"), "{head}");
            assert!(head.contains("\r\ncontent-length: 5\r\n"), "{head}");
            assert_eq!(sent, b"hello");
        }
    }

    #[tokio::test]
    async fn a_peer_that_accepts_and_never_answers_fails_the_transfer() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/b/k", listener.local_addr().unwrap());
        let held = tokio::spawn(async move {
            let mut socks = Vec::new();
            while let Ok((sock, _)) = listener.accept().await {
                socks.push(sock);
            }
        });
        let store = HttpObjectStore::with_timeouts(
            Duration::from_millis(200),
            Duration::from_millis(200),
            Duration::from_secs(5),
        );
        let guard = Duration::from_secs(2);
        let up = tokio::time::timeout(
            guard,
            store.upload(&url, b"x".to_vec(), "sha", "text/plain"),
        )
        .await
        .expect("upload hung past the guard");
        assert!(matches!(up, Err(SyncError::Transfer(_))), "{up:?}");
        let down = tokio::time::timeout(guard, store.download(&url))
            .await
            .expect("download hung past the guard");
        assert!(matches!(down, Err(SyncError::Transfer(_))), "{down:?}");
        held.abort();
    }

    #[tokio::test]
    async fn a_body_still_arriving_at_the_transfer_limit_is_a_failure_of_that_object() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/b/k", listener.local_addr().unwrap());
        let held = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut head = [0u8; 4096];
            let _ = sock.read(&mut head).await.unwrap();
            sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\npart")
                .await
                .unwrap();
            // The rest of the body never comes; the socket stays open.
            std::future::pending::<()>().await;
        });
        let store = HttpObjectStore::with_timeouts(
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_millis(300),
        );
        let down = tokio::time::timeout(Duration::from_secs(3), store.download(&url))
            .await
            .expect("download hung past the guard");
        assert!(
            matches!(down, Err(SyncError::TransferTimedOut(_))),
            "{down:?}"
        );
        assert!(!down.unwrap_err().is_transient());
        held.abort();
    }
}

//! The object store seam: moves file bytes to and from presigned URLs.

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

/// [`ObjectStore`] over HTTP(S).
#[derive(Debug, Clone, Default)]
pub struct HttpObjectStore {
    client: reqwest::Client,
}

impl HttpObjectStore {
    /// A store with a fresh HTTP client.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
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
            Err(SyncError::Transfer(format!(
                "PUT answered {}",
                res.status()
            )))
        }
    }

    async fn download(&self, url: &str) -> Result<Vec<u8>, SyncError> {
        let res = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|e| transfer(&e))?;
        if !res.status().is_success() {
            return Err(SyncError::Transfer(format!(
                "GET answered {}",
                res.status()
            )));
        }
        Ok(res.bytes().await.map_err(|e| transfer(&e))?.to_vec())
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
}

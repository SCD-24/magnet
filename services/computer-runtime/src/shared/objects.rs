//! The object store holding file bytes, and its S3/MinIO implementation.

use async_trait::async_trait;
use sha2::{Digest, Sha256};

use super::listing::ListPage;
use crate::presign::{Presigner, S3Config};

/// The versioning state of the bucket, as `GetBucketVersioning` reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BucketVersioning {
    /// Versioning was never enabled: the answer carries no `Status`. A `DeleteObject` removes the
    /// bytes.
    Unversioned,
    /// `Status` is `Enabled`: a `DeleteObject` only adds a delete marker and the bytes stay.
    Enabled,
    /// `Status` is `Suspended`: versions written while it was enabled may still exist.
    Suspended,
}

impl BucketVersioning {
    /// Reads the body of a `GetBucketVersioning` answer. Fails closed: `None` unless the body is
    /// a `VersioningConfiguration` document (an optional XML declaration, then the root element
    /// with any namespace prefix). Only such a document without a `Status` child counts as
    /// never versioned; an empty body, an HTML page, an `Error` or a `ListBucketResult` is `None`,
    /// as is a `Status` other than `Enabled` or `Suspended`, an unterminated or repeated `Status`
    /// element, or a `Status` this reader does not recognise.
    #[must_use]
    pub fn parse(xml: &str) -> Option<Self> {
        let mut doc = xml.trim_start_matches('\u{feff}').trim();
        if doc.starts_with("<?xml") {
            doc = doc.split_once("?>")?.1.trim_start();
        }
        let rest = doc.strip_prefix('<')?;
        let name_end = rest.find(|c: char| c.is_whitespace() || c == '>' || c == '/')?;
        let root = &rest[..name_end];
        let prefix = match root.rsplit_once(':') {
            Some((p, local)) if local == "VersioningConfiguration" && !p.is_empty() => {
                format!("{p}:")
            }
            None if root == "VersioningConfiguration" => String::new(),
            _ => return None,
        };
        let start_tag_end = rest.find('>')?;
        let body = if rest[..start_tag_end].ends_with('/') {
            // `<VersioningConfiguration .../>`: nothing may follow it.
            if rest.len() > start_tag_end + 1 {
                return None;
            }
            ""
        } else {
            let inner = &rest[start_tag_end + 1..];
            inner.strip_suffix(&format!("</{prefix}VersioningConfiguration>"))?
        };
        let open = format!("<{prefix}Status>");
        let Some((_, after)) = body.split_once(&open) else {
            // No `Status` child; any other mention of one is a form this reader cannot trust.
            return if body.contains("Status") {
                None
            } else {
                Some(Self::Unversioned)
            };
        };
        let (status, tail) = after.split_once(&format!("</{prefix}Status>"))?;
        if tail.contains("Status") {
            return None;
        }
        match status.trim() {
            "Enabled" => Some(Self::Enabled),
            "Suspended" => Some(Self::Suspended),
            _ => None,
        }
    }
}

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

    /// The bucket's versioning state (`s3:GetBucketVersioning`). The retention sweep runs only
    /// while it is [`BucketVersioning::Unversioned`], because a delete on a versioned bucket
    /// leaves the bytes behind. The error text carries no bucket name, key or path.
    async fn bucket_versioning(&self, _now: i64) -> Result<BucketVersioning, String> {
        Err("bucket_versioning is not supported".to_string())
    }

    /// One `ListObjectsV2` page: up to `max_keys` objects in key order after `start_after`
    /// (`None`: from the first). The orphan backfill (#1430, R6) lists the whole bucket this way,
    /// the last key of a page being the `start_after` of the next. The page is parsed fail-closed
    /// ([`ListPage::parse`]) and the error text carries no bucket, key or URL.
    async fn list_objects(
        &self,
        _start_after: Option<&str>,
        _max_keys: usize,
        _now: i64,
    ) -> Result<ListPage, String> {
        Err("list_objects is not supported".to_string())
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
    /// The configured bucket: a listing answer must name it.
    bucket: String,
}

/// Longest wait for the object store on a HEAD probe.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
/// Largest `GetBucketVersioning` answer read; the real one is under 200 bytes.
const VERSIONING_MAX_BYTES: usize = 16 * 1024;
/// Largest `ListObjectsV2` page read: 1000 keys of at most 512 bytes (the table's CHECK) with
/// their `LastModified`, `ETag`, `Size` and `StorageClass`, entity-escaped, fit in a fraction of it.
const LIST_MAX_BYTES: usize = 4 * 1024 * 1024;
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
            // Every request is presigned for one URL; a redirect would send the answer of
            // another host through the parser, or the signature to it.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        Some(Self {
            client,
            internal,
            public,
            bucket: cfg.bucket.clone(),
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

    async fn bucket_versioning(&self, now: i64) -> Result<BucketVersioning, String> {
        let mut res = self
            .client
            .get(self.internal.versioning_url(now))
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        if !res.status().is_success() {
            return Err(format!("object store answered {}", res.status()));
        }
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url().to_string())? {
            if body.len() + chunk.len() > VERSIONING_MAX_BYTES {
                return Err("versioning answer is too large".to_string());
            }
            body.extend_from_slice(&chunk);
        }
        let text = String::from_utf8(body).map_err(|_| "versioning answer is not UTF-8")?;
        BucketVersioning::parse(&text).ok_or_else(|| "versioning answer is not understood".into())
    }

    async fn list_objects(
        &self,
        start_after: Option<&str>,
        max_keys: usize,
        now: i64,
    ) -> Result<ListPage, String> {
        let asked = u32::try_from(max_keys.clamp(1, 1000)).unwrap_or(1000);
        let mut res = self
            .client
            .get(self.internal.list_url(start_after, asked, now))
            .timeout(OBJECT_TIMEOUT)
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        if !res.status().is_success() {
            return Err(format!("object store answered {}", res.status()));
        }
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url().to_string())? {
            if body.len() + chunk.len() > LIST_MAX_BYTES {
                return Err("listing answer is too large".to_string());
            }
            body.extend_from_slice(&chunk);
        }
        let text = String::from_utf8(body).map_err(|_| "listing answer is not UTF-8")?;
        ListPage::parse(&text, &self.bucket, start_after, asked as usize)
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

    /// Answers one request with `status` and `body`, and returns the request head (lowercased).
    async fn answer_one(listener: TcpListener, status: &str, body: &str) -> String {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 8192];
        let n = sock.read(&mut buf).await.unwrap();
        let head = String::from_utf8_lossy(&buf[..n]).to_lowercase();
        let reply = format!(
            "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        sock.write_all(reply.as_bytes()).await.unwrap();
        head
    }

    async fn versioning_via(
        status: &'static str,
        body: &'static str,
    ) -> (Result<BucketVersioning, String>, String) {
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
        let server = tokio::spawn(answer_one(listener, status, body));
        let got = objects.bucket_versioning(1_700_000_000).await;
        (got, server.await.unwrap())
    }

    const NS: &str = "xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"";

    #[test]
    fn a_versioning_answer_is_read_by_its_status() {
        let empty = format!("<VersioningConfiguration {NS}></VersioningConfiguration>");
        let self_closed = format!("<VersioningConfiguration {NS}/>");
        let enabled = format!(
            "<VersioningConfiguration {NS}><Status>Enabled</Status></VersioningConfiguration>"
        );
        let suspended = format!("<VersioningConfiguration {NS}><Status>Suspended</Status><MfaDelete>Disabled</MfaDelete></VersioningConfiguration>");
        assert_eq!(
            BucketVersioning::parse(&empty),
            Some(BucketVersioning::Unversioned)
        );
        assert_eq!(
            BucketVersioning::parse(&self_closed),
            Some(BucketVersioning::Unversioned)
        );
        let declared = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n{empty}\n");
        assert_eq!(
            BucketVersioning::parse(&declared),
            Some(BucketVersioning::Unversioned)
        );
        assert_eq!(
            BucketVersioning::parse(&enabled),
            Some(BucketVersioning::Enabled)
        );
        assert_eq!(
            BucketVersioning::parse(&suspended),
            Some(BucketVersioning::Suspended)
        );
        let wrap = |inner: &str| {
            format!("<VersioningConfiguration {NS}>{inner}</VersioningConfiguration>")
        };
        assert_eq!(
            BucketVersioning::parse(&wrap("<Status>Maybe</Status>")),
            None
        );
        assert_eq!(BucketVersioning::parse(&wrap("<Status>Enabled")), None);
        assert_eq!(
            BucketVersioning::parse(&wrap("<Status>Enabled</Status><Status>Suspended</Status>")),
            None
        );
    }

    #[test]
    fn a_body_that_is_not_a_versioning_configuration_is_not_understood() {
        for body in [
            "",
            "   \n",
            "<html>proxy ok</html>",
            "<ListBucketResult><Name>b</Name></ListBucketResult>",
            "<Error><Code>NotImplemented</Code></Error>",
            "<Status>Enabled</Status>",
            "<s3:Status>Enabled</s3:Status>",
            "<VersioningConfiguration>",
            "<VersioningConfiguration><Status>Enabled</Status>",
            "<VersioningConfigurationX/>",
            "<VersioningConfiguration/><!-- trailing -->",
            "<?xml version=\"1.0\"?>",
            "<Wrapper><VersioningConfiguration/></Wrapper>",
            "<VersioningConfiguration><Status >Enabled</Status ></VersioningConfiguration>",
        ] {
            assert_eq!(BucketVersioning::parse(body), None, "{body:?}");
        }
    }

    #[test]
    fn a_prefixed_versioning_configuration_is_read_by_its_status() {
        assert_eq!(
            BucketVersioning::parse(
                "<s3:VersioningConfiguration xmlns:s3=\"x\"><s3:Status>Enabled</s3:Status></s3:VersioningConfiguration>"
            ),
            Some(BucketVersioning::Enabled)
        );
        assert_eq!(
            BucketVersioning::parse("<s3:VersioningConfiguration xmlns:s3=\"x\"/>"),
            Some(BucketVersioning::Unversioned)
        );
    }

    #[tokio::test]
    async fn a_failed_versioning_request_names_no_url_bucket_or_signature() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let objects = S3Objects::new(&S3Config {
            endpoint,
            public_endpoint: None,
            bucket: "secret-bucket".into(),
            region: "us-east-1".into(),
            access_key: "AKIDEXAMPLE".into(),
            secret_key: "sk".into(),
        })
        .unwrap();
        let err = objects.bucket_versioning(1_700_000_000).await.unwrap_err();
        for leak in [
            "secret-bucket",
            "AKIDEXAMPLE",
            "X-Amz",
            "http://",
            "127.0.0.1",
        ] {
            assert!(!err.contains(leak), "{leak}: {err}");
        }
    }

    #[tokio::test]
    async fn the_versioning_check_asks_for_the_versioning_subresource_of_the_bucket() {
        let body = format!("<VersioningConfiguration {NS}/>");
        let body: &'static str = Box::leak(body.into_boxed_str());
        let (got, head) = versioning_via("200 OK", body).await;
        assert_eq!(got, Ok(BucketVersioning::Unversioned));
        assert!(head.starts_with("get /b?"), "{head}");
        assert!(head.contains("&versioning=&x-amz-signature="), "{head}");
    }

    #[tokio::test]
    async fn a_redirected_versioning_check_is_refused_and_not_followed() {
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let location = format!("http://{}/elsewhere", target.local_addr().unwrap());
        let status: &'static str =
            Box::leak(format!("302 Found\r\nlocation: {location}").into_boxed_str());
        let body: &'static str =
            Box::leak(format!("<VersioningConfiguration {NS}/>").into_boxed_str());
        let (got, _) = versioning_via(status, body).await;
        assert_eq!(got.unwrap_err(), "object store answered 302 Found");
        let followed =
            tokio::time::timeout(std::time::Duration::from_millis(200), target.accept()).await;
        assert!(followed.is_err(), "the redirect was followed");
    }

    #[tokio::test]
    async fn the_versioning_check_reports_enabled_and_fails_on_a_denied_or_odd_answer() {
        let (got, _) = versioning_via(
            "200 OK",
            "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>",
        )
        .await;
        assert_eq!(got, Ok(BucketVersioning::Enabled));
        let (got, _) =
            versioning_via("403 Forbidden", "<Error><Code>AccessDenied</Code></Error>").await;
        assert_eq!(got.unwrap_err(), "object store answered 403 Forbidden");
        let (got, _) = versioning_via("200 OK", "<Status>Maybe</Status>").await;
        assert!(got.is_err());
        let (got, _) = versioning_via("200 OK", "").await;
        assert_eq!(got.unwrap_err(), "versioning answer is not understood");
        let (got, _) = versioning_via("200 OK", "<html>proxy ok</html>").await;
        assert!(got.is_err());
    }

    async fn list_via(
        status: &'static str,
        body: String,
        start_after: Option<&'static str>,
    ) -> (Result<ListPage, String>, String) {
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
        let body: &'static str = Box::leak(body.into_boxed_str());
        let server = tokio::spawn(answer_one(listener, status, body));
        let got = objects.list_objects(start_after, 1000, 1_700_000_000).await;
        (got, server.await.unwrap())
    }

    #[tokio::test]
    async fn a_listing_asks_for_one_v2_page_after_the_start_key_and_reads_the_answer() {
        let body = format!(
            "<ListBucketResult {NS}><Name>b</Name><IsTruncated>false</IsTruncated>\
             <Contents><Key>u/k</Key><LastModified>2026-12-05T10:20:30.000Z</LastModified>\
             <Size>7</Size></Contents></ListBucketResult>"
        );
        let (got, head) = list_via("200 OK", body, Some("t")).await;
        let page = got.unwrap();
        assert_eq!(page.objects.len(), 1);
        assert!(!page.truncated);
        assert!(head.starts_with("get /b?"), "{head}");
        assert!(
            head.contains("&list-type=2&max-keys=1000&start-after=t&x-amz-signature="),
            "{head}"
        );
    }

    #[tokio::test]
    async fn a_failed_odd_or_redirected_listing_is_an_error_without_url_or_key() {
        let (got, _) = list_via("403 Forbidden", "<Error/>".into(), None).await;
        assert_eq!(got.unwrap_err(), "object store answered 403 Forbidden");
        let (got, _) = list_via("200 OK", "<html>proxy ok</html>".into(), None).await;
        assert!(got.unwrap_err().starts_with("listing answer refused"));
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let location = format!("http://{}/elsewhere", target.local_addr().unwrap());
        let status: &'static str =
            Box::leak(format!("302 Found\r\nlocation: {location}").into_boxed_str());
        let (got, _) = list_via(status, "<x/>".into(), Some("secret-key")).await;
        assert_eq!(got.unwrap_err(), "object store answered 302 Found");
        let followed =
            tokio::time::timeout(std::time::Duration::from_millis(200), target.accept()).await;
        assert!(followed.is_err(), "the redirect was followed");
    }

    #[tokio::test]
    async fn a_listing_that_cannot_connect_names_no_url_bucket_or_start_key() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let objects = S3Objects::new(&S3Config {
            endpoint,
            public_endpoint: None,
            bucket: "secret-bucket".into(),
            region: "us-east-1".into(),
            access_key: "AKIDEXAMPLE".into(),
            secret_key: "sk".into(),
        })
        .unwrap();
        let err = objects
            .list_objects(Some("secret-start-key"), 10, 1_700_000_000)
            .await
            .unwrap_err();
        for leak in [
            "secret-bucket",
            "secret-start-key",
            "AKIDEXAMPLE",
            "X-Amz",
            "http://",
            "127.0.0.1",
        ] {
            assert!(!err.contains(leak), "{leak}: {err}");
        }
    }

    #[tokio::test]
    async fn a_listing_larger_than_the_cap_is_refused() {
        let big = "x".repeat(LIST_MAX_BYTES + 1);
        let (got, _) = list_via("200 OK", big, None).await;
        assert_eq!(got.unwrap_err(), "listing answer is too large");
    }
}

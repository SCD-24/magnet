//! The object store holding file bytes, and its S3/MinIO implementation.

use async_trait::async_trait;

use crate::presign::{Presigner, S3Config};

/// The object store holding file bytes.
#[async_trait]
pub trait ObjectStore: Send + Sync {
    /// Presigned PUT URL for `key`, valid [`EXPIRES_SECS`](crate::presign::EXPIRES_SECS) from
    /// `now`.
    fn put_url(&self, key: &str, now: i64) -> String;
    /// Presigned GET URL for `key`.
    fn get_url(&self, key: &str, now: i64) -> String;
    /// Size of the object at `key`, `None` when it does not exist.
    async fn size(&self, key: &str, now: i64) -> Result<Option<i64>, String>;

    /// Stores `bytes` at `key` from this process (over an internal presigned URL).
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
        let client = reqwest::Client::builder()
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
    fn put_url(&self, key: &str, now: i64) -> String {
        self.public.put_url(key, now)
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
            .map_err(|e| e.to_string())?;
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
        let res = self
            .client
            .put(self.internal.put_url(key, now))
            .timeout(OBJECT_TIMEOUT)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(bytes)
            .send()
            .await
            .map_err(|e| e.to_string())?;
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
            .map_err(|e| e.to_string())?;
        match res.status() {
            reqwest::StatusCode::NOT_FOUND => return Ok(None),
            s if !s.is_success() => return Err(format!("object store answered {s}")),
            _ => {}
        }
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
            if body.len() + chunk.len() > max_bytes {
                return Err("object exceeds the read limit".to_string());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Some(body))
    }

    async fn delete_object(&self, key: &str, now: i64) -> Result<(), String> {
        let res = self
            .client
            .delete(self.internal.url("DELETE", key, now))
            .timeout(OBJECT_TIMEOUT)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        match res.status() {
            s if s.is_success() || s == reqwest::StatusCode::NOT_FOUND => Ok(()),
            s => Err(format!("object store answered {s}")),
        }
    }
}

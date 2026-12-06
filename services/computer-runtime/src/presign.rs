//! Offline AWS Signature V4 presigned URLs (path-style) for the S3/MinIO bucket that holds
//! shared-file bytes. Nothing here talks to the network; the signature is computed locally.

use std::fmt::Write as _;

use sha2::{Digest, Sha256};

use crate::config::MAX_SHARED_FILE_BYTES;

/// Lifetime of every presigned URL (5 minutes).
pub const EXPIRES_SECS: i64 = 300;

const ALGORITHM: &str = "AWS4-HMAC-SHA256";
const SERVICE: &str = "s3";
const HMAC_BLOCK: usize = 64;

/// Where and as whom to sign.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct S3Config {
    /// Endpoint the runtime itself reaches the bucket at, e.g. `http://minio:9000`.
    pub endpoint: String,
    /// Endpoint embedded in URLs handed to VMs; `endpoint` when unset.
    pub public_endpoint: Option<String>,
    /// Bucket name.
    pub bucket: String,
    /// Signing region.
    pub region: String,
    /// Access key id.
    pub access_key: String,
    /// Secret access key.
    pub secret_key: String,
}

/// Signs requests against one endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Presigner {
    scheme: String,
    authority: String,
    bucket: String,
    region: String,
    access_key: String,
    secret_key: String,
}

/// Object key of a content-addressed shared file uploaded by `agent_id` for `user_id`.
#[must_use]
pub fn object_key(user_id: &str, agent_id: &str, sha256: &str) -> String {
    format!("shared/{user_id}/{agent_id}/{sha256}")
}

/// Whether `key` is a content-addressed object (`shared/<user>/<agent>/<64 lowercase hex>`),
/// which other rows and uploaders may share and so is never discarded inline.
#[must_use]
pub fn is_content_addressed(key: &str) -> bool {
    let mut parts = key.split('/');
    let (Some("shared"), Some(user), Some(agent), Some(sha), None) = (
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
    ) else {
        return false;
    };
    !user.is_empty()
        && !agent.is_empty()
        && sha.len() == 64
        && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Why an upload could not be signed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignError {
    /// The content hash is not 64 lowercase hex characters.
    InvalidSha256,
    /// The length is negative or above [`MAX_SHARED_FILE_BYTES`].
    InvalidSize,
}

impl std::fmt::Display for SignError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidSha256 => "invalid_sha256",
            Self::InvalidSize => "invalid_size",
        })
    }
}

impl std::error::Error for SignError {}

/// The one body a signed upload accepts.
struct Body<'a> {
    sha256: &'a str,
    size_bytes: i64,
}

/// Whether `s` is a SHA-256 digest in lowercase hex.
pub(crate) fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn hmac(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut block = [0u8; HMAC_BLOCK];
    if key.len() > HMAC_BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let pad = |b: u8| block.iter().map(|k| k ^ b).collect::<Vec<u8>>();
    let mut inner = Sha256::new();
    inner.update(pad(0x36));
    inner.update(data);
    let mut outer = Sha256::new();
    outer.update(pad(0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// Percent-encodes everything except `A-Za-z0-9-_.~` (and `/` when `keep_slash`).
fn encode(s: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else if b == b'/' && keep_slash {
            out.push('/');
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// `YYYY-MM-DDTHH:MM:SSZ` of Unix seconds.
#[must_use]
pub fn rfc3339(secs: i64) -> String {
    let (_, s) = amz_dates(secs);
    format!(
        "{}-{}-{}T{}:{}:{}Z",
        &s[0..4],
        &s[4..6],
        &s[6..8],
        &s[9..11],
        &s[11..13],
        &s[13..15]
    )
}

/// `(YYYYMMDD, YYYYMMDDTHHMMSSZ)` of Unix seconds.
fn amz_dates(secs: i64) -> (String, String) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let date = format!("{year:04}{month:02}{day:02}");
    let stamp = format!(
        "{date}T{:02}{:02}{:02}Z",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60
    );
    (date, stamp)
}

impl Presigner {
    /// Signs against `endpoint` (`http(s)://host[:port]`); `None` when it is malformed.
    #[must_use]
    pub fn new(
        endpoint: &str,
        bucket: &str,
        region: &str,
        access_key: &str,
        secret_key: &str,
    ) -> Option<Self> {
        let (scheme, rest) = endpoint.trim_end_matches('/').split_once("://")?;
        if !matches!(scheme, "http" | "https") || rest.is_empty() || rest.contains(['/', '?', '#'])
        {
            return None;
        }
        Some(Self {
            scheme: scheme.to_string(),
            authority: rest.to_string(),
            bucket: bucket.to_string(),
            region: region.to_string(),
            access_key: access_key.to_string(),
            secret_key: secret_key.to_string(),
        })
    }

    fn path_of(&self, key: &str) -> String {
        format!("/{}/{}", encode(&self.bucket, false), encode(key, true))
    }

    /// Presigned URL for `method` on `key`, valid [`EXPIRES_SECS`] from `now`.
    #[must_use]
    pub fn url(&self, method: &str, key: &str, now: i64) -> String {
        self.sign(
            method,
            &self.authority,
            &self.path_of(key),
            now,
            EXPIRES_SECS,
            None,
        )
    }

    /// Presigned PUT URL for `key` that accepts only a body of exactly `size_bytes` bytes whose
    /// SHA-256 is `sha256`: `content-length`, `host` and `x-amz-content-sha256` are signed and
    /// the payload hash is `sha256`, so the uploader must send both headers with these values.
    pub fn put_url(
        &self,
        key: &str,
        sha256: &str,
        size_bytes: i64,
        now: i64,
    ) -> Result<String, SignError> {
        if !is_sha256(sha256) {
            return Err(SignError::InvalidSha256);
        }
        if !(0..=MAX_SHARED_FILE_BYTES).contains(&size_bytes) {
            return Err(SignError::InvalidSize);
        }
        let body = Body { sha256, size_bytes };
        Ok(self.sign(
            "PUT",
            &self.authority,
            &self.path_of(key),
            now,
            EXPIRES_SECS,
            Some(&body),
        ))
    }

    /// Presigned GET URL for `key`.
    #[must_use]
    pub fn get_url(&self, key: &str, now: i64) -> String {
        self.url("GET", key, now)
    }

    /// Presigned HEAD URL for `key`.
    #[must_use]
    pub fn head_url(&self, key: &str, now: i64) -> String {
        self.url("HEAD", key, now)
    }

    /// Presigned GET URL for the bucket's `versioning` subresource (`GetBucketVersioning`).
    #[must_use]
    pub fn versioning_url(&self, now: i64) -> String {
        let path = format!("/{}", encode(&self.bucket, false));
        self.sign_with(
            "GET",
            &self.authority,
            &path,
            now,
            EXPIRES_SECS,
            None,
            "&versioning=",
        )
    }

    /// Presigned GET URL for one `ListObjectsV2` page of the bucket: up to `max_keys` keys after
    /// `start_after` (none: from the first key). The parameter names sort after every `X-Amz-*`
    /// name and, among themselves, in the order written below, which the signature needs. The
    /// URL carries `start-after`, which is a key: callers never log it.
    #[must_use]
    pub fn list_url(&self, start_after: Option<&str>, max_keys: u32, now: i64) -> String {
        let path = format!("/{}", encode(&self.bucket, false));
        let mut query = format!("&list-type=2&max-keys={max_keys}");
        if let Some(key) = start_after {
            let _ = write!(query, "&start-after={}", encode(key, false));
        }
        self.sign_with(
            "GET",
            &self.authority,
            &path,
            now,
            EXPIRES_SECS,
            None,
            &query,
        )
    }

    /// Signs `method` on an already-encoded `path` of `authority` (the part the AWS test
    /// vectors pin down). Without `body` only `host` is signed and the payload is unsigned.
    fn sign(
        &self,
        method: &str,
        authority: &str,
        path: &str,
        now: i64,
        expires: i64,
        body: Option<&Body<'_>>,
    ) -> String {
        self.sign_with(method, authority, path, now, expires, body, "")
    }

    /// [`sign`](Self::sign) for a request with more query parameters: `query` is `&name=value`
    /// pairs, names and values already encoded, in the order of their names. Lower-case names
    /// (`versioning`, `list-type`, ...) sort after every `X-Amz-*` parameter, so they end the
    /// canonical query.
    #[allow(clippy::too_many_arguments)]
    fn sign_with(
        &self,
        method: &str,
        authority: &str,
        path: &str,
        now: i64,
        expires: i64,
        body: Option<&Body<'_>>,
        extra_query: &str,
    ) -> String {
        let (date, stamp) = amz_dates(now);
        let scope = format!("{date}/{}/{SERVICE}/aws4_request", self.region);
        let credential = format!("{}/{scope}", self.access_key);
        let (headers, signed, payload) = match body {
            None => (
                format!("host:{authority}\n"),
                "host",
                "UNSIGNED-PAYLOAD".to_string(),
            ),
            Some(b) => (
                format!(
                    "content-length:{}\nhost:{authority}\nx-amz-content-sha256:{}\n",
                    b.size_bytes, b.sha256
                ),
                "content-length;host;x-amz-content-sha256",
                b.sha256.to_string(),
            ),
        };
        let query = format!(
            "X-Amz-Algorithm={ALGORITHM}&X-Amz-Credential={}&X-Amz-Date={stamp}\
             &X-Amz-Expires={expires}&X-Amz-SignedHeaders={}",
            encode(&credential, false),
            encode(signed, false)
        );
        let canonical =
            format!("{method}\n{path}\n{query}{extra_query}\n{headers}\n{signed}\n{payload}");
        let to_sign = format!(
            "{ALGORITHM}\n{stamp}\n{scope}\n{}",
            hex::encode(Sha256::digest(canonical.as_bytes()))
        );
        let mut key = hmac(
            format!("AWS4{}", self.secret_key).as_bytes(),
            date.as_bytes(),
        )
        .to_vec();
        for part in [self.region.as_str(), SERVICE, "aws4_request"] {
            key = hmac(&key, part.as_bytes()).to_vec();
        }
        let signature = hex::encode(hmac(&key, to_sign.as_bytes()));
        format!(
            "{}://{authority}{path}?{query}{extra_query}&X-Amz-Signature={signature}",
            self.scheme
        )
    }
}

#[cfg(test)]
mod tests;

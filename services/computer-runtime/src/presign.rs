use std::fmt::Write as _;

use sha2::{Digest, Sha256};

use crate::config::MAX_SHARED_FILE_BYTES;

pub const EXPIRES_SECS: i64 = 300;

const ALGORITHM: &str = "AWS4-HMAC-SHA256";
const SERVICE: &str = "s3";
const HMAC_BLOCK: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct S3Config {
    pub endpoint: String,
    pub public_endpoint: Option<String>,
    pub bucket: String,
    pub region: String,
    pub access_key: String,
    pub secret_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Presigner {
    scheme: String,
    authority: String,
    bucket: String,
    region: String,
    access_key: String,
    secret_key: String,
}

#[must_use]
pub fn object_key(user_id: &str, agent_id: &str, sha256: &str) -> String {
    format!("shared/{user_id}/{agent_id}/{sha256}")
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignError {
    InvalidSha256,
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

struct Body<'a> {
    sha256: &'a str,
    size_bytes: i64,
}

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

fn amz_dates(secs: i64) -> (String, String) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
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

    #[must_use]
    pub fn get_url(&self, key: &str, now: i64) -> String {
        self.url("GET", key, now)
    }

    #[must_use]
    pub fn head_url(&self, key: &str, now: i64) -> String {
        self.url("HEAD", key, now)
    }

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

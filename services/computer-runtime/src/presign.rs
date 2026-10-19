//! Offline AWS Signature V4 presigned URLs (path-style) for the S3/MinIO bucket that holds
//! shared-file bytes. Nothing here talks to the network; the signature is computed locally.

use std::fmt::Write as _;

use sha2::{Digest, Sha256};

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

/// Object key of a user's content-addressed shared file.
#[must_use]
pub fn object_key(user_id: &str, sha256: &str) -> String {
    format!("shared/{user_id}/{sha256}")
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

    /// Presigned URL for `method` on `key`, valid [`EXPIRES_SECS`] from `now`.
    #[must_use]
    pub fn url(&self, method: &str, key: &str, now: i64) -> String {
        let path = format!("/{}/{}", encode(&self.bucket, false), encode(key, true));
        self.sign(method, &self.authority, &path, now, EXPIRES_SECS)
    }

    /// Presigned PUT URL for `key`.
    #[must_use]
    pub fn put_url(&self, key: &str, now: i64) -> String {
        self.url("PUT", key, now)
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

    /// Signs `method` on an already-encoded `path` of `authority` (the part the AWS test
    /// vectors pin down).
    fn sign(&self, method: &str, authority: &str, path: &str, now: i64, expires: i64) -> String {
        let (date, stamp) = amz_dates(now);
        let scope = format!("{date}/{}/{SERVICE}/aws4_request", self.region);
        let credential = format!("{}/{scope}", self.access_key);
        let query = format!(
            "X-Amz-Algorithm={ALGORITHM}&X-Amz-Credential={}&X-Amz-Date={stamp}\
             &X-Amz-Expires={expires}&X-Amz-SignedHeaders=host",
            encode(&credential, false)
        );
        let canonical =
            format!("{method}\n{path}\n{query}\nhost:{authority}\n\nhost\nUNSIGNED-PAYLOAD");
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
            "{}://{authority}{path}?{query}&X-Amz-Signature={signature}",
            self.scheme
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The AWS documentation's presigned-GET example (Signature V4, query string auth).
    fn aws_example() -> Presigner {
        Presigner::new(
            "https://examplebucket.s3.amazonaws.com",
            "examplebucket",
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        )
        .unwrap()
    }

    #[test]
    fn matches_the_aws_documentation_vector() {
        // 2013-05-24T00:00:00Z
        let url = aws_example().sign(
            "GET",
            "examplebucket.s3.amazonaws.com",
            "/test.txt",
            1_369_353_600,
            86_400,
        );
        assert_eq!(
            url,
            "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256\
             &X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request\
             &X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host\
             &X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
        );
    }

    #[test]
    fn hmac_matches_rfc_4231_case_2() {
        assert_eq!(
            hex::encode(hmac(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn dates_format_as_amz() {
        assert_eq!(
            amz_dates(1_369_353_600),
            ("20130524".into(), "20130524T000000Z".into())
        );
        assert_eq!(
            amz_dates(1_709_251_199),
            ("20240229".into(), "20240229T235959Z".into())
        );
        assert_eq!(amz_dates(0).1, "19700101T000000Z");
    }

    #[test]
    fn put_urls_are_path_style_five_minutes_and_scoped_to_the_key() {
        let p = Presigner::new(
            "http://minio:9000/",
            "magnet-shared",
            "us-east-1",
            "ak",
            "sk",
        )
        .unwrap();
        let key = object_key("01ARZ3NDEKTSV4RRFFQ69G5FAV", &"ab".repeat(32));
        let url = p.put_url(&key, 1_700_000_000);
        assert!(url.starts_with(&format!(
            "http://minio:9000/magnet-shared/shared/01ARZ3NDEKTSV4RRFFQ69G5FAV/{}?",
            "ab".repeat(32)
        )));
        assert!(url.contains("X-Amz-Expires=300"));
        assert!(url.contains("X-Amz-Date=20231114T221320Z"));
        assert!(url.contains("X-Amz-SignedHeaders=host"));
        // Same inputs, same URL; another method or key changes the signature.
        assert_eq!(url, p.put_url(&key, 1_700_000_000));
        let sig = |u: &str| u.rsplit_once("X-Amz-Signature=").unwrap().1.to_string();
        assert_eq!(sig(&url).len(), 64);
        assert_ne!(sig(&url), sig(&p.get_url(&key, 1_700_000_000)));
        assert_ne!(sig(&url), sig(&p.put_url("shared/other/x", 1_700_000_000)));
        assert_ne!(sig(&url), sig(&p.put_url(&key, 1_700_000_001)));
    }

    #[test]
    fn keys_are_percent_encoded_per_segment() {
        assert_eq!(encode("a b/ü~.-_", true), "a%20b/%C3%BC~.-_");
        assert_eq!(encode("a/b", false), "a%2Fb");
    }

    #[test]
    fn malformed_endpoints_are_refused() {
        for bad in ["minio:9000", "ftp://minio", "http://", "http://minio/x"] {
            assert!(Presigner::new(bad, "b", "r", "a", "s").is_none(), "{bad}");
        }
    }
}

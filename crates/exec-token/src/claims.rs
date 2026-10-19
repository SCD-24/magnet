//! Token claims and body hashing.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Required `aud` claim value.
pub const AUDIENCE_EGRESS_PROXY: &str = "egress-proxy";
/// Maximum lifetime (`exp - iat`) in seconds.
pub const MAX_TOKEN_TTL_SECS: u64 = 60;

/// Destination the token authorises.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Destination {
    /// URL scheme.
    pub scheme: String,
    /// Host name.
    pub host: String,
    /// Port.
    pub port: u16,
    /// HTTP method.
    pub method: String,
    /// Required path prefix.
    pub path_prefix: String,
}

/// Execution token claims.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claims {
    /// Unique id (replay key).
    pub jti: String,
    /// Issuer.
    pub iss: String,
    /// Audience.
    pub aud: String,
    /// Agent id.
    pub sub: String,
    /// User id.
    pub uid: String,
    /// Task id.
    pub tid: String,
    /// Action hash (hex).
    pub ah: String,
    /// Body hash (hex), for writes.
    pub bh: Option<String>,
    /// Destination.
    pub dst: Destination,
    /// Credential handle.
    pub cred: String,
    /// Issued-at, unix seconds.
    pub iat: u64,
    /// Expiry, unix seconds.
    pub exp: u64,
    /// Max uses.
    pub n: u32,
    /// Redirect budget: how many same-host redirects the proxy may follow.
    /// Absent in tokens minted before this claim existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rd: Option<u8>,
}

/// Hex SHA-256 of a request body.
#[must_use]
pub fn body_hash(body: &[u8]) -> String {
    hex::encode(Sha256::digest(body))
}

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const AUDIENCE_EGRESS_PROXY: &str = "egress-proxy";
pub const MAX_TOKEN_TTL_SECS: u64 = 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Destination {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub method: String,
    pub path_prefix: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claims {
    pub jti: String,
    pub iss: String,
    pub aud: String,
    pub sub: String,
    pub uid: String,
    pub tid: String,
    pub ah: String,
    pub bh: Option<String>,
    pub dst: Destination,
    pub cred: String,
    pub iat: u64,
    pub exp: u64,
    pub n: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rd: Option<u8>,
}

#[must_use]
pub fn body_hash(body: &[u8]) -> String {
    hex::encode(Sha256::digest(body))
}

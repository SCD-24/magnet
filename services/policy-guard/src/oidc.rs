//! OIDC token validation against the Identity Provider's JWKS, and the step-up check.
//!
//! The guard validates the user's token itself; it never trusts a caller's assertion of the
//! acting user. Tokens are never logged.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use jsonwebtoken::jwk::{AlgorithmParameters, Jwk, JwkSet};
use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};
use serde::de::DeserializeOwned;
use serde::Deserialize;

#[cfg(test)]
mod tests;

/// Signature algorithms accepted for user tokens. ES384 and RS384 are accepted so the identity
/// provider's realm keys can move to a P-384 key or a SHA-384 signature (PQC-6a) without downtime;
/// nothing signs with them yet. Never add `none` or an HMAC algorithm: the token header decides
/// which algorithm is tried, and the key set only ever holds public keys.
/// Keep in step with `ACCEPTED_ALGORITHMS` in `packages/service-kit/src/oidc.ts`.
const ACCEPTED_ALGS: [Algorithm; 4] = [
    Algorithm::RS256,
    Algorithm::ES256,
    Algorithm::ES384,
    Algorithm::RS384,
];
/// Allowed clock skew when checking `exp`, seconds.
const CLOCK_LEEWAY_SECS: u64 = 5;
/// Timeout of one JWKS fetch.
const JWKS_TIMEOUT: Duration = Duration::from_secs(5);
/// The RSA key bounds ring enforced for RS256 (`RSA_PKCS1_2048_8192_SHA256`; also applied to
/// RS384): the modulus length in bits (rounded up to whole bytes) and the range of the public
/// exponent. The maximum modulus is kept at 4096 bits, below ring's 8192.
const RSA_MIN_MODULUS_BITS: usize = 2048;
const RSA_MAX_MODULUS_BITS: usize = 4096;
const RSA_MIN_EXPONENT: u64 = 3;
const RSA_MAX_EXPONENT: u64 = (1 << 33) - 1;
const BITS_PER_BYTE: usize = 8;

/// A validated user identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    /// Token issuer.
    pub issuer: String,
    /// Token subject.
    pub subject: String,
    /// Authentication context class reference.
    pub acr: Option<String>,
    /// Time of the last interactive authentication, unix seconds.
    pub auth_time: Option<i64>,
}

/// Why a token could not be validated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OidcError {
    /// The token is malformed, expired, foreign or badly signed.
    Invalid,
    /// The JWKS could not be fetched.
    Unavailable,
}

/// Validates user OIDC tokens.
#[async_trait]
pub trait TokenVerifier: Send + Sync {
    /// Validates `token` and returns the identity it carries.
    async fn verify(&self, token: &str) -> Result<Identity, OidcError>;
}

/// Step-up requirements for risky approvals.
#[derive(Debug, Clone)]
pub struct StepUp {
    /// `acr` value that counts as step-up.
    pub acr: String,
    /// Maximum age of `auth_time`, seconds.
    pub max_age_secs: i64,
}

/// True when `id` authenticated at the step-up level within the allowed age at `now`.
#[must_use]
pub fn step_up_satisfied(id: &Identity, policy: &StepUp, now: i64) -> bool {
    let acr_ok = id.acr.as_deref() == Some(policy.acr.as_str());
    let fresh = id
        .auth_time
        .is_some_and(|t| now.saturating_sub(t) <= policy.max_age_secs);
    acr_ok && fresh
}

/// Identity Provider settings.
#[derive(Debug, Clone)]
pub struct OidcConfig {
    /// Expected `iss`.
    pub issuer: String,
    /// Expected `aud`.
    pub audience: String,
    /// Optional JWKS endpoint override; discovered from the issuer when `None`.
    pub jwks_url: Option<String>,
}

#[derive(Deserialize)]
struct Discovery {
    jwks_uri: String,
}

#[derive(Deserialize)]
struct Claims {
    iss: String,
    sub: String,
    acr: Option<String>,
    auth_time: Option<i64>,
}

/// Verifier that fetches signing keys from the identity provider's JWKS endpoint, refetching on unknown `kid`.
pub struct JwksVerifier {
    cfg: OidcConfig,
    http: reqwest::Client,
    keys: Mutex<HashMap<String, DecodingKey>>,
}

impl JwksVerifier {
    /// Creates a verifier; no network access happens until the first token.
    pub fn new(cfg: OidcConfig) -> Result<Self, reqwest::Error> {
        let http = service_kit::http_client::builder()
            .timeout(JWKS_TIMEOUT)
            .build()?;
        Ok(Self {
            cfg,
            http,
            keys: Mutex::new(HashMap::new()),
        })
    }

    fn cached(&self, kid: &str) -> Option<DecodingKey> {
        self.keys.lock().ok()?.get(kid).cloned()
    }

    async fn get_json<T: DeserializeOwned>(&self, url: &str) -> Result<T, OidcError> {
        let fetched = self.http.get(url).send().await;
        let resp = fetched
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| OidcError::Unavailable)?;
        resp.json().await.map_err(|_| OidcError::Unavailable)
    }

    async fn jwks_uri(&self) -> Result<String, OidcError> {
        if let Some(u) = &self.cfg.jwks_url {
            return Ok(u.clone());
        }
        let issuer = self.cfg.issuer.trim_end_matches('/');
        let doc: Discovery = self
            .get_json(&format!("{issuer}/.well-known/openid-configuration"))
            .await?;
        Ok(doc.jwks_uri)
    }

    async fn refresh(&self) -> Result<(), OidcError> {
        let uri = self.jwks_uri().await?;
        let set: JwkSet = self.get_json(&uri).await?;
        let map = set.keys.iter().filter_map(decoding_key).collect();
        *self.keys.lock().map_err(|_| OidcError::Unavailable)? = map;
        Ok(())
    }

    async fn key_for(&self, kid: &str) -> Result<DecodingKey, OidcError> {
        if let Some(k) = self.cached(kid) {
            return Ok(k);
        }
        self.refresh().await?;
        self.cached(kid).ok_or(OidcError::Invalid)
    }

    fn validation(&self, alg: Algorithm) -> Validation {
        let mut v = Validation::new(alg);
        v.leeway = CLOCK_LEEWAY_SECS;
        v.set_issuer(&[&self.cfg.issuer]);
        v.set_audience(&[&self.cfg.audience]);
        v.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        v
    }
}

/// The `kid` and decoding key of `jwk`, or `None` for a key without a `kid`, one that does not
/// decode, or an RSA key ring would have refused.
fn decoding_key(jwk: &Jwk) -> Option<(String, DecodingKey)> {
    let kid = jwk.common.key_id.clone()?;
    if !ring_would_accept(jwk) {
        tracing::warn!(kid = %kid, "JWKS RSA key outside ring's RS256 bounds; dropped");
        return None;
    }
    Some((kid, DecodingKey::from_jwk(jwk).ok()?))
}

/// Keeps ring's RSA key refusals, whichever crate verifies: a modulus with a leading zero byte,
/// an even one or one under [`RSA_MIN_MODULUS_BITS`], and an exponent with a leading zero byte,
/// an even one or one outside [`RSA_MIN_EXPONENT`]..=[`RSA_MAX_EXPONENT`]. It also refuses a
/// modulus over [`RSA_MAX_MODULUS_BITS`], which ring took, on purpose. That fails closed, and
/// Keycloak issues 2048-bit keys.
fn ring_would_accept(jwk: &Jwk) -> bool {
    let AlgorithmParameters::RSA(rsa) = &jwk.algorithm else {
        return true;
    };
    match (
        URL_SAFE_NO_PAD.decode(&rsa.n),
        URL_SAFE_NO_PAD.decode(&rsa.e),
    ) {
        (Ok(n), Ok(e)) => rsa_modulus_ok(&n) && rsa_exponent_ok(&e),
        _ => false,
    }
}

fn rsa_modulus_ok(n: &[u8]) -> bool {
    let minimal = n.first().is_some_and(|&b| b != 0);
    let odd = n.last().is_some_and(|&b| b & 1 == 1);
    minimal
        && odd
        && n.len() * BITS_PER_BYTE >= RSA_MIN_MODULUS_BITS
        && n.len() * BITS_PER_BYTE <= RSA_MAX_MODULUS_BITS
}

fn rsa_exponent_ok(e: &[u8]) -> bool {
    let minimal = e.first().is_some_and(|&b| b != 0);
    if !minimal || e.len() > size_of::<u64>() {
        return false;
    }
    let value = e
        .iter()
        .fold(0u64, |acc, &b| (acc << u8::BITS) | u64::from(b));
    value & 1 == 1 && (RSA_MIN_EXPONENT..=RSA_MAX_EXPONENT).contains(&value)
}

#[async_trait]
impl TokenVerifier for JwksVerifier {
    async fn verify(&self, token: &str) -> Result<Identity, OidcError> {
        let header = decode_header(token).map_err(|_| OidcError::Invalid)?;
        if !ACCEPTED_ALGS.contains(&header.alg) {
            return Err(OidcError::Invalid);
        }
        let kid = header.kid.ok_or(OidcError::Invalid)?;
        let key = self.key_for(&kid).await?;
        let data = decode::<Claims>(token, &key, &self.validation(header.alg))
            .map_err(|_| OidcError::Invalid)?;
        let c = data.claims;
        if c.sub.is_empty() {
            return Err(OidcError::Invalid);
        }
        Ok(Identity {
            issuer: c.iss,
            subject: c.sub,
            acr: c.acr,
            auth_time: c.auth_time,
        })
    }
}

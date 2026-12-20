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

const ACCEPTED_ALGS: [Algorithm; 4] = [
    Algorithm::RS256,
    Algorithm::ES256,
    Algorithm::ES384,
    Algorithm::RS384,
];
const CLOCK_LEEWAY_SECS: u64 = 5;
const JWKS_TIMEOUT: Duration = Duration::from_secs(5);
const RSA_MIN_MODULUS_BITS: usize = 2048;
const RSA_MAX_MODULUS_BITS: usize = 4096;
const RSA_MIN_EXPONENT: u64 = 3;
const RSA_MAX_EXPONENT: u64 = (1 << 33) - 1;
const BITS_PER_BYTE: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub issuer: String,
    pub subject: String,
    pub acr: Option<String>,
    pub auth_time: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OidcError {
    Invalid,
    Unavailable,
}

#[async_trait]
pub trait TokenVerifier: Send + Sync {
    async fn verify(&self, token: &str) -> Result<Identity, OidcError>;
}

#[derive(Debug, Clone)]
pub struct StepUp {
    pub acr: String,
    pub max_age_secs: i64,
}

#[must_use]
pub fn step_up_satisfied(id: &Identity, policy: &StepUp, now: i64) -> bool {
    let acr_ok = id.acr.as_deref() == Some(policy.acr.as_str());
    let fresh = id
        .auth_time
        .is_some_and(|t| now.saturating_sub(t) <= policy.max_age_secs);
    acr_ok && fresh
}

#[derive(Debug, Clone)]
pub struct OidcConfig {
    pub issuer: String,
    pub audience: String,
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

pub struct JwksVerifier {
    cfg: OidcConfig,
    http: reqwest::Client,
    keys: Mutex<HashMap<String, DecodingKey>>,
}

impl JwksVerifier {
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

fn decoding_key(jwk: &Jwk) -> Option<(String, DecodingKey)> {
    let kid = jwk.common.key_id.clone()?;
    if !ring_would_accept(jwk) {
        tracing::warn!(kid = %kid, "JWKS RSA key outside ring's RS256 bounds; dropped");
        return None;
    }
    Some((kid, DecodingKey::from_jwk(jwk).ok()?))
}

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

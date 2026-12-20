use std::fmt;
use std::sync::{Arc, OnceLock};

use rustls::crypto::aws_lc_rs::{self, kx_group};
use rustls::crypto::CryptoProvider;

pub const KX_ENV: &str = "MAGNET_TLS_KX";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KxMode {
    HybridFirst,
    Classical,
}

#[derive(Clone, PartialEq, Eq)]
pub struct KxModeError {
    value: String,
}

impl fmt::Display for KxModeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{KX_ENV} must be unset, empty or `classical`, got `{}`",
            self.value
        )
    }
}

impl fmt::Debug for KxModeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl std::error::Error for KxModeError {}

pub fn parse_mode(value: Option<&str>) -> Result<KxMode, KxModeError> {
    match value.map(str::trim) {
        None | Some("") => Ok(KxMode::HybridFirst),
        Some("classical") => Ok(KxMode::Classical),
        Some(other) => Err(KxModeError {
            value: other.to_owned(),
        }),
    }
}

#[must_use]
pub fn provider_for(mode: KxMode) -> CryptoProvider {
    let mut provider = aws_lc_rs::default_provider();
    provider.kx_groups = match mode {
        KxMode::HybridFirst => vec![
            kx_group::X25519MLKEM768,
            kx_group::X25519,
            kx_group::SECP256R1,
            kx_group::SECP384R1,
        ],
        KxMode::Classical => vec![kx_group::X25519, kx_group::SECP256R1, kx_group::SECP384R1],
    };
    provider
}

static PROVIDER: OnceLock<Result<Arc<CryptoProvider>, KxModeError>> = OnceLock::new();

fn process_provider() -> &'static Result<Arc<CryptoProvider>, KxModeError> {
    PROVIDER.get_or_init(|| {
        let value = std::env::var(KX_ENV).ok();
        parse_mode(value.as_deref()).map(|mode| Arc::new(provider_for(mode)))
    })
}

#[must_use]
pub fn provider() -> Arc<CryptoProvider> {
    match process_provider() {
        Ok(provider) => Arc::clone(provider),
        Err(e) => panic!("{e}"),
    }
}

pub fn install_default() -> Result<(), KxModeError> {
    let provider = process_provider().clone()?;
    let _ = CryptoProvider::clone(&provider).install_default();
    Ok(())
}

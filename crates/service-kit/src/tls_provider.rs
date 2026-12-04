//! The rustls crypto provider every Rust service uses: aws-lc-rs, with the hybrid key exchange
//! X25519MLKEM768 offered first and the classical groups after it.
//!
//! Only the key exchange changes. Certificates, trust roots, ALPN and TLS versions are decided by
//! the callers, and authentication stays classical. A peer that does not support the hybrid group
//! negotiates X25519 as before. `MAGNET_TLS_KX=classical` removes the hybrid group from the list
//! without a rebuild (it does not change the library).

use std::fmt;
use std::sync::{Arc, OnceLock};

use rustls::crypto::aws_lc_rs::{self, kx_group};
use rustls::crypto::CryptoProvider;

/// Environment variable that selects the key exchange mode.
pub const KX_ENV: &str = "MAGNET_TLS_KX";

/// Which key exchange groups a provider offers, in order of preference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KxMode {
    /// X25519MLKEM768, then X25519, secp256r1, secp384r1.
    HybridFirst,
    /// X25519, secp256r1, secp384r1.
    Classical,
}

/// `MAGNET_TLS_KX` held a value this module does not know.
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

/// Same text as `Display`, so a `main` that returns this error prints the variable's name.
impl fmt::Debug for KxModeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl std::error::Error for KxModeError {}

/// The mode for a value of [`KX_ENV`]: `None`, empty or blank is [`KxMode::HybridFirst`],
/// `classical` is [`KxMode::Classical`], anything else is an error.
///
/// # Errors
/// An unknown value, so a typo cannot silently leave the hybrid group on or off.
pub fn parse_mode(value: Option<&str>) -> Result<KxMode, KxModeError> {
    match value.map(str::trim) {
        None | Some("") => Ok(KxMode::HybridFirst),
        Some("classical") => Ok(KxMode::Classical),
        Some(other) => Err(KxModeError {
            value: other.to_owned(),
        }),
    }
}

/// An aws-lc-rs provider whose key exchange groups are exactly the list for `mode`.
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

/// The process provider, built once from the environment.
static PROVIDER: OnceLock<Result<Arc<CryptoProvider>, KxModeError>> = OnceLock::new();

fn process_provider() -> &'static Result<Arc<CryptoProvider>, KxModeError> {
    PROVIDER.get_or_init(|| {
        let value = std::env::var(KX_ENV).ok();
        parse_mode(value.as_deref()).map(|mode| Arc::new(provider_for(mode)))
    })
}

/// [`provider_for`] with the mode from `MAGNET_TLS_KX`, read once per process.
///
/// # Panics
/// When `MAGNET_TLS_KX` holds an unknown value. `main` calls [`install_default`] first, which
/// returns that error instead, so a service refuses to start before this can panic.
#[must_use]
pub fn provider() -> Arc<CryptoProvider> {
    match process_provider() {
        Ok(provider) => Arc::clone(provider),
        Err(e) => panic!("{e}"),
    }
}

/// Installs [`provider`] as the process default. Call it first thing in `main`. A second call, or
/// a default installed earlier, is left alone.
///
/// # Errors
/// `MAGNET_TLS_KX` holds an unknown value.
pub fn install_default() -> Result<(), KxModeError> {
    let provider = process_provider().clone()?;
    // Err only means a default is already installed: nothing to do.
    let _ = CryptoProvider::clone(&provider).install_default();
    Ok(())
}

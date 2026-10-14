//! Execution tokens: PASETO `v4.public` tokens minted by policy-guard and
//! verified by the egress proxy. Pure logic, no I/O.

mod claims;
mod keys;
mod token;

#[cfg(test)]
mod tests;

pub use claims::{body_hash, Claims, Destination, AUDIENCE_EGRESS_PROXY, MAX_TOKEN_TTL_SECS};
pub use keys::{KeySet, SigningKey, ED25519_PUBLIC_KEY_LEN};
pub use token::{mint, verify, MintError, TokenError, CLOCK_SKEW_SECS};

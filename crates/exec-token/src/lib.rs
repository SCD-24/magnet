//! Execution tokens: PASETO `v4.public` tokens minted by policy-guard and
//! verified by the egress proxy (egress tokens) and the computer runtime and
//! VM daemon (action tokens), plus key sets signed by the key-set root key
//! for the VM daemon, plus control tokens verified by the VM daemon. Pure
//! logic, no I/O.

mod action;
mod claims;
mod control;
mod keys;
mod keyset;
mod token;

#[cfg(test)]
mod action_tests;
#[cfg(test)]
mod control_tests;
#[cfg(test)]
mod keyset_tests;
#[cfg(test)]
mod tests;

pub use action::{
    mint_action, verify_action, ActionClaims, AUDIENCE_AGENT_COMPUTER, MAX_ACTION_TOKEN_TTL_SECS,
};
pub use claims::{body_hash, Claims, Destination, AUDIENCE_EGRESS_PROXY, MAX_TOKEN_TTL_SECS};
pub use control::{
    mint_control, verify_control, ControlClaims, AUDIENCE_DESKTOP_CONTROL,
    MAX_CONTROL_TOKEN_TTL_SECS,
};
pub use keys::{KeySet, SigningKey, ED25519_PUBLIC_KEY_LEN};
pub use keyset::{
    mint_key_set, verify_key_set, KeySetClaims, PublishedKey, AUDIENCE_KEY_SET, KEY_SET_ROOT_KID,
    MAX_KEY_SET_TTL_SECS,
};
pub use token::{mint, verify, MintError, TokenError, CLOCK_SKEW_SECS};

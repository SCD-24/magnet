//! Execution-token signing: key loading, rotation, minting and key push.

mod keys;
mod push;
mod root;

use std::time::{SystemTime, UNIX_EPOCH};

use exec_token::{ActionClaims, Claims, ControlClaims};

pub use keys::{KeyError, Keyring, LoadedKey, SharedKeyring, ROTATION_LEAD_SECS};
pub use push::{next_delay, push_bounded, push_once, run_push_loop, PUSH_TIMEOUT};
pub use root::{load_root_key, sign_key_set, ROOT_KEY_FILE};

/// Current unix time in seconds.
#[must_use]
pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// No usable signing key, or signing failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MintFailure {
    /// No key is active at this time.
    NoActiveKey,
    /// The token library refused to sign.
    Sign,
}

/// A minted token with the key id that signed it.
pub struct Minted {
    /// The serialized token (secret: never log).
    pub token: String,
    /// Signing key id.
    pub kid: String,
}

/// Mints `claims` with the active key at `now`.
pub fn mint(keyring: &Keyring, claims: &Claims, now: u64) -> Result<Minted, MintFailure> {
    let key = keyring.active(now).ok_or(MintFailure::NoActiveKey)?;
    let token = exec_token::mint(&key.signing, claims).map_err(|_| MintFailure::Sign)?;
    Ok(Minted {
        token,
        kid: key.signing.kid.clone(),
    })
}

/// Seconds past an action token's `exp` that the VM daemon still accepts it, so the signing key
/// must stay valid (and published) at least that long after `exp`.
pub const ACTION_TOKEN_GRACE_SECS: u64 = 420;

/// Mints action `claims` with the newest active key that stays valid until `exp` plus
/// [`ACTION_TOKEN_GRACE_SECS`].
pub fn mint_action(
    keyring: &Keyring,
    claims: &ActionClaims,
    now: u64,
) -> Result<Minted, MintFailure> {
    let until = claims.exp.saturating_add(ACTION_TOKEN_GRACE_SECS);
    let key = keyring
        .active_until(now, until)
        .ok_or(MintFailure::NoActiveKey)?;
    let token = exec_token::mint_action(&key.signing, claims).map_err(|_| MintFailure::Sign)?;
    Ok(Minted {
        token,
        kid: key.signing.kid.clone(),
    })
}

/// Mints control `claims` with the newest active key that stays valid until `exp`.
pub fn mint_control(
    keyring: &Keyring,
    claims: &ControlClaims,
    now: u64,
) -> Result<Minted, MintFailure> {
    let key = keyring
        .active_until(now, claims.exp)
        .ok_or(MintFailure::NoActiveKey)?;
    let token = exec_token::mint_control(&key.signing, claims).map_err(|_| MintFailure::Sign)?;
    Ok(Minted {
        token,
        kid: key.signing.kid.clone(),
    })
}

#[cfg(test)]
mod tests {
    use exec_token::{SigningKey, AUDIENCE_AGENT_COMPUTER};

    use super::*;

    fn claims(iat: u64, exp: u64) -> ActionClaims {
        ActionClaims {
            jti: "j".into(),
            iss: "policy-guard".into(),
            aud: AUDIENCE_AGENT_COMPUTER.into(),
            sub: "a".into(),
            uid: "u".into(),
            tid: "t".into(),
            rid: "r".into(),
            did: "d".into(),
            tool: "computer@1:click".into(),
            ah: "h".into(),
            iat,
            exp,
        }
    }

    fn ring(not_after: u64) -> Keyring {
        Keyring::new(vec![LoadedKey {
            signing: SigningKey::from_secret_bytes("k", &[3u8; 32]).unwrap(),
            not_before: 0,
            not_after,
        }])
    }

    #[test]
    fn action_key_must_outlive_exp_by_the_daemon_grace() {
        let c = claims(10_000, 10_060);
        let short = ring(10_060 + ACTION_TOKEN_GRACE_SECS - 1);
        assert_eq!(
            mint_action(&short, &c, 10_000).err(),
            Some(MintFailure::NoActiveKey)
        );
        let enough = ring(10_060 + ACTION_TOKEN_GRACE_SECS);
        assert_eq!(mint_action(&enough, &c, 10_000).unwrap().kid, "k");
    }

    #[test]
    fn action_token_longer_than_the_cap_is_refused() {
        let c = claims(10_000, 10_301);
        assert_eq!(
            mint_action(&ring(u64::MAX), &c, 10_000).err(),
            Some(MintFailure::Sign)
        );
    }
}

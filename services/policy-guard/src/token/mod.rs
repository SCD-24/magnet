mod keys;
mod push;
mod root;

use exec_token::{ActionClaims, Claims, ControlClaims};

pub use keys::{KeyError, Keyring, LoadedKey, SharedKeyring, ROTATION_LEAD_SECS};
pub use push::{next_delay, push_bounded, push_once, run_push_loop, PUSH_TIMEOUT};
pub use root::{load_root_key, sign_key_set, ROOT_KEY_FILE};

pub use service_kit::unix_now;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MintFailure {
    NoActiveKey,
    Sign,
}

pub struct Minted {
    pub token: String,
    pub kid: String,
}

pub fn mint(keyring: &Keyring, claims: &Claims, now: u64) -> Result<Minted, MintFailure> {
    let key = keyring.active(now).ok_or(MintFailure::NoActiveKey)?;
    let token = exec_token::mint(&key.signing, claims).map_err(|_| MintFailure::Sign)?;
    Ok(Minted {
        token,
        kid: key.signing.kid.clone(),
    })
}

pub const ACTION_TOKEN_GRACE_SECS: u64 = 420;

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
            una: false,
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

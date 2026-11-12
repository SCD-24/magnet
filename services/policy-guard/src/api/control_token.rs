//! `IssueControlToken`: a short-lived control token that lets the user's viewer input reach the
//! agent's desktop at the VM daemon.
//!
//! The user comes only from the OIDC token the guard validates itself and must own the agent;
//! the gRPC caller (the Platform API) is merely allowed to relay it, after the user's explicit
//! take-over. The runtime-written control lock is never consulted.

use exec_token::{ControlClaims, AUDIENCE_DESKTOP_CONTROL};
use guard_proto::guard::v1::{
    GetAgentPrincipalRequest, IssueControlTokenRequest, IssueControlTokenResponse,
};
use prost_types::Timestamp;
use tonic::Status;

use super::approval::authenticate;
use super::check_egress::principal_status;
use super::convert::{is_ulid, new_ulid};
use super::record::TOKEN_ISSUER;
use super::Deps;
use crate::config::CONTROL_TOKEN_TTL_SECS;
use crate::token::{self, unix_now};

/// Mints a control token for `req.agent_id` on behalf of the user behind `req.user_oidc_token`.
pub async fn handle(
    d: &Deps,
    req: IssueControlTokenRequest,
) -> Result<IssueControlTokenResponse, Status> {
    if !is_ulid(&req.agent_id) {
        return Err(Status::invalid_argument("agent_id_must_be_ulid"));
    }
    let actor = authenticate(d, &req.user_oidc_token).await?;
    let lookup = GetAgentPrincipalRequest {
        user_id: actor.user_id.clone(),
        agent_id: req.agent_id.clone(),
    };
    let found = d.principals.get_agent_principal(lookup).await;
    found.map_err(|e| principal_status(&e))?;
    let now = unix_now();
    let claims = ControlClaims {
        jti: new_ulid(),
        iss: TOKEN_ISSUER.to_string(),
        aud: AUDIENCE_DESKTOP_CONTROL.to_string(),
        sub: req.agent_id,
        uid: actor.user_id,
        iat: now,
        exp: now.saturating_add(CONTROL_TOKEN_TTL_SECS),
    };
    let minted = token::mint_control(&d.keyring.current(), &claims, now).map_err(|e| {
        tracing::error!(error = ?e, agent_id = %claims.sub, "control token mint failed");
        Status::unavailable("signing_unavailable")
    })?;
    Ok(IssueControlTokenResponse {
        control_token: minted.token,
        expires_at: Some(Timestamp {
            seconds: i64::try_from(claims.exp).unwrap_or(i64::MAX),
            nanos: 0,
        }),
    })
}

#[cfg(test)]
mod tests {
    use tonic::Code;

    use super::principal_status;
    use crate::clients::ClientError;

    #[test]
    fn registry_errors_map_to_the_shared_check_egress_statuses() {
        let down = principal_status(&ClientError::Unavailable("x".into()));
        assert_eq!(down.code(), Code::Unavailable);
        assert_eq!(down.message(), "dependency_unavailable");
        let gone = principal_status(&ClientError::NotFound);
        assert_eq!(gone.code(), Code::NotFound);
        assert_eq!(gone.message(), "agent_not_found");
    }
}

//! `PostRestore` over gRPC: what the daemon of a guest restored from a snapshot runs before the
//! guest is used again (clock resync, its own leaf certificate checked, relayed egress
//! connections closed, `/shared` sync woken).

use std::sync::PoisonError;
use std::time::SystemTime;

use guard_proto::vmdaemon::v1::{IdentityState, PostRestoreRequest, PostRestoreResponse};

use super::grpc::{daemon_error, desktop_client, unix_nanos};
use super::{GrpcDesktopDriver, GuestIdentity, PostRestoreOutcome, POST_RESTORE_DEADLINE};
use crate::driver::{DriverError, VmSpec};

/// The identity state a daemon answered.
fn identity_of(r: &PostRestoreResponse) -> GuestIdentity {
    match IdentityState::try_from(r.identity) {
        Ok(IdentityState::Valid) => GuestIdentity::Valid,
        Ok(IdentityState::Expiring) => GuestIdentity::Expiring,
        Ok(IdentityState::Expired) => GuestIdentity::Expired,
        Ok(IdentityState::Unreadable) => GuestIdentity::Unreadable,
        Ok(IdentityState::Unspecified) | Err(_) => GuestIdentity::Unknown,
    }
}

impl GrpcDesktopDriver {
    /// Calls `PostRestore` on the daemon of `vm` with `now`, on the cached channel (retried once
    /// on a fresh one, as the call is idempotent), within [`POST_RESTORE_DEADLINE`].
    pub(super) async fn call_post_restore(
        &self,
        vm: &VmSpec,
        now: SystemTime,
    ) -> Result<PostRestoreOutcome, DriverError> {
        let request = PostRestoreRequest {
            unix_nanos: unix_nanos(now)?,
        };
        let call = self
            .channels
            .idempotent(self.dialer.as_ref(), vm, |channel| async move {
                desktop_client(channel).post_restore(request).await
            });
        let answer = tokio::time::timeout(POST_RESTORE_DEADLINE, call)
            .await
            .map_err(|_| DriverError::new("vm-daemon: post_restore deadline exceeded"))??;
        match answer {
            Ok(r) => {
                let r = r.into_inner();
                Ok(PostRestoreOutcome::Answered {
                    clock_applied: r.clock_applied,
                    identity: identity_of(&r),
                    relay_connections_reset: r.relay_connections_reset,
                })
            }
            Err(s) if s.code() == tonic::Code::Unimplemented => Ok(self.unsupported(&vm.id)),
            Err(s) => Err(daemon_error(&s)),
        }
    }

    /// Notes that the daemon of `vm_id` has no `PostRestore`; logged the first time per VM only.
    fn unsupported(&self, vm_id: &str) -> PostRestoreOutcome {
        let mut seen = self
            .post_restore_unsupported
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if seen.insert(vm_id.to_string()) {
            tracing::debug!(
                vm_id,
                "vm-daemon has no PostRestore: falling back to SetClock"
            );
        }
        PostRestoreOutcome::Unsupported
    }
}

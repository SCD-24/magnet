//! Who is on the other end of a connection, and the one `egress.decision`
//! line each of its requests produces.

use std::sync::Arc;

use http::{Method, Request, Response};
use hyper::body::Incoming;

use super::vm_registry::handle_registry;
use super::vm_serve::handle_vm;
use super::{handle, ProxyState};
use crate::decision::{self, CallerKind, Decision, ReasonCode, SecretWithheld, Verdict};
use crate::forward::ProxyBody;
use crate::vm::gate::Who;
use crate::vm::policy::{HTTPS_PORT, HTTP_PORT};
use crate::vm::preamble::VmHead;

/// Who is on the other end of a connection.
#[derive(Clone, Debug)]
pub enum Caller {
    /// A service on the 4212 listener.
    Service,
    /// A guest VM; `vm_id` comes from its preamble and is attribution only.
    Vm {
        /// Guest VM id.
        vm_id: String,
        /// The VM's owner, from a version 2 preamble; `None` means no injection.
        user_id: Option<String>,
        /// Agent ULID from a `MAGNET-AGENT` line; never the `system` marker.
        agent_id: Option<String>,
        /// True for the `MAGNET-AGENT system` marker (root system traffic).
        system: bool,
        /// True when the agent line ends in `nocred`: served by the registries
        /// path, with no credential and no Guard check.
        nocred: bool,
        /// Whether routes attached only to `agent_id` may be used; see [`Who::attached_secrets`].
        attached_secrets: bool,
        /// Whether root can act as a sibling on the shared VM; see [`Who::shared_root`].
        shared_root: bool,
        /// Why the Guard could not answer for the named agent; see [`Who::placement_failure`].
        placement_failure: Option<&'static str>,
    },
}

impl From<VmHead> for Caller {
    fn from(head: VmHead) -> Self {
        Self::Vm {
            vm_id: head.vm_id,
            user_id: head.user_id,
            agent_id: head.agent_id,
            system: head.system,
            nocred: head.nocred,
            attached_secrets: head.attached_secrets,
            shared_root: head.shared_root,
            placement_failure: head.placement_failure,
        }
    }
}

/// Method, host and port of a request target (absolute or authority form).
fn target_of(req: &Request<Incoming>) -> (String, String, u16) {
    let uri = req.uri();
    let default = if uri.scheme_str() == Some("https") || req.method() == Method::CONNECT {
        HTTPS_PORT
    } else {
        HTTP_PORT
    };
    let host = uri.host().unwrap_or_default().to_ascii_lowercase();
    (
        req.method().to_string(),
        host,
        uri.port_u16().unwrap_or(default),
    )
}

/// Serves one request and logs exactly one `egress.decision` line for it.
pub(super) async fn logged(
    state: Arc<ProxyState>,
    caller: Caller,
    req: Request<Incoming>,
) -> Response<ProxyBody> {
    let (method, host, port) = target_of(&req);
    let mut agent = (None, false);
    let mut root_shared = false;
    let (kind, vm_id, resp) = match caller {
        Caller::Service => (CallerKind::Service, None, handle(state, req).await),
        Caller::Vm {
            vm_id,
            user_id,
            agent_id,
            system,
            nocred,
            attached_secrets,
            shared_root,
            placement_failure,
        } => {
            let who = Who {
                user: user_id.as_deref(),
                agent: agent_id.as_deref(),
                system,
                attached_secrets,
                shared_root,
                placement_failure,
            };
            let resp = if nocred {
                handle_registry(state, &vm_id, who, req).await
            } else {
                handle_vm(state, &vm_id, who, req).await
            };
            agent = (agent_id, system);
            root_shared = shared_root;
            (CallerKind::Vm, Some(vm_id), resp)
        }
    };
    let reason = resp.extensions().get::<ReasonCode>().copied();
    let verdict = reason.map_or(Verdict::Allow, |_| Verdict::Refuse);
    let withheld = resp.extensions().get::<SecretWithheld>().copied();
    decision::emit_connect(
        &Decision {
            decision: verdict,
            reason: reason.map_or("ok", |r| r.0),
            method,
            host,
            port,
            status: resp.status().as_u16(),
            caller: kind,
            vm_id,
            cred: None,
        },
        agent.0.as_deref(),
        agent.1,
        (withheld, root_shared),
    );
    resp
}

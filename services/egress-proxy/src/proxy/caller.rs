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

#[derive(Clone, Debug)]
pub enum Caller {
    Service,
    Vm {
        vm_id: String,
        user_id: Option<String>,
        agent_id: Option<String>,
        system: bool,
        nocred: bool,
        attached_secrets: bool,
        shared_root: bool,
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

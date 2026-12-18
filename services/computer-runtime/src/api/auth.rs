//! Caller and id checks of the `Computer` service.

use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Status};

use crate::config::{
    AGENT_RUNTIME_WORKLOAD, AGENT_WORKER_WORKLOAD, ALLOWED_CALLERS, PLATFORM_API_WORKLOAD,
    VM_WORKLOAD_PREFIX,
};

/// The system user id: server-side context only; it must never come from a request.
const SYSTEM_USER_ID: &str = "00000000000000000000000000";

/// Refuses every workload except the Platform API and the Agent Runtime.
pub fn check_caller(peer: &SpiffeId) -> Result<(), Status> {
    if ALLOWED_CALLERS.contains(&peer.workload()) {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the Agent Worker, the only caller of `ExecuteComputerAction`
/// and `EraseUserComputers`.
pub fn check_executor(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == AGENT_WORKER_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the Platform API, the only caller of `DeleteOwnComputer`.
pub fn check_platform_api(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == PLATFORM_API_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the Agent Runtime, the only caller of the sub-agent workspace
/// RPCs.
pub fn check_agent_runtime(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == AGENT_RUNTIME_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the VM `vm_id` itself (`/vm/<vm_id>`).
pub fn check_vm_caller(peer: &SpiffeId, vm_id: &str) -> Result<(), Status> {
    match peer.workload().strip_prefix(VM_WORKLOAD_PREFIX) {
        Some(id) if !id.is_empty() && id == vm_id => Ok(()),
        _ => Err(Status::permission_denied("caller_not_allowed")),
    }
}

pub(super) fn authorize<T>(request: &Request<T>) -> Result<(), Status> {
    check_caller(&peer_spiffe_id(request)?)
}

pub(crate) use service_kit::mtls::is_ulid;

/// Validates the `user_id` of a request: a ULID, never the system user.
pub(super) fn user_id(user_id: &str) -> Result<(), Status> {
    if !is_ulid(user_id) || user_id == SYSTEM_USER_ID {
        return Err(Status::invalid_argument("user_id must be a ULID"));
    }
    Ok(())
}

/// Validates the `(user_id, agent_id)` of a request.
pub(super) fn ids(user_id: &str, agent_id: &str) -> Result<(), Status> {
    self::user_id(user_id)?;
    if !is_ulid(agent_id) {
        return Err(Status::invalid_argument("agent_id must be a ULID"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

    fn peer(uri: &str) -> Result<(), Status> {
        check_caller(&SpiffeId::parse(uri).unwrap())
    }

    #[test]
    fn platform_api_and_agent_runtime_are_allowed() {
        assert!(peer("spiffe://magnet.local/platform-api").is_ok());
        assert!(peer("spiffe://magnet.local/agent-runtime").is_ok());
    }

    #[test]
    fn only_the_named_vm_may_call_the_shared_file_rpcs() {
        let vm = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_vm_caller(&id(&format!("spiffe://magnet.local/vm/{vm}")), vm).is_ok());
        for uri in [
            "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAY".to_string(),
            "spiffe://magnet.local/platform-api".to_string(),
            "spiffe://magnet.local/agent-runtime".to_string(),
            format!("spiffe://magnet.local/agent/{vm}"),
            format!("spiffe://magnet.local/vm/{vm}/x"),
        ] {
            let err = check_vm_caller(&id(&uri), vm).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn only_the_agent_worker_may_execute_actions_and_it_may_do_nothing_else() {
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_executor(&id("spiffe://magnet.local/agent-worker")).is_ok());
        assert!(check_caller(&id("spiffe://magnet.local/agent-worker")).is_err());
        for uri in [
            "spiffe://magnet.local/platform-api",
            "spiffe://magnet.local/agent-runtime",
            "spiffe://magnet.local/policy-guard",
            "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
            "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        ] {
            let err = check_executor(&id(uri)).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
        }
    }

    #[test]
    fn only_the_platform_api_may_delete_an_own_computer() {
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_platform_api(&id("spiffe://magnet.local/platform-api")).is_ok());
        for uri in [
            "spiffe://magnet.local/agent-runtime",
            "spiffe://magnet.local/agent-worker",
        ] {
            let err = check_platform_api(&id(uri)).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn only_the_agent_runtime_may_call_the_sub_agent_workspace_rpcs() {
        let id = |uri: &str| SpiffeId::parse(uri).unwrap();
        assert!(check_agent_runtime(&id("spiffe://magnet.local/agent-runtime")).is_ok());
        for uri in [
            "spiffe://magnet.local/platform-api",
            "spiffe://magnet.local/agent-worker",
            "spiffe://magnet.local/policy-guard",
            "spiffe://magnet.local/agent-runtime/x",
            "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
            "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV",
        ] {
            let err = check_agent_runtime(&id(uri)).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn every_other_caller_is_permission_denied() {
        let agent = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";
        for uri in [
            agent,
            "spiffe://magnet.local/egress-proxy",
            "spiffe://magnet.local/policy-guard",
            "spiffe://magnet.local/platform-api/x",
        ] {
            let err = peer(uri).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied, "{uri}");
            assert_eq!(err.message(), "caller_not_allowed");
        }
    }

    #[test]
    fn every_request_names_a_user_and_an_agent() {
        assert!(ids(USER, AGENT).is_ok());
        for bad in [
            ids(USER, ""),
            ids(USER, "nope"),
            ids("nope", AGENT),
            ids("", ""),
            ids(SYSTEM_USER_ID, AGENT),
        ] {
            assert_eq!(bad.unwrap_err().code(), tonic::Code::InvalidArgument);
        }
    }

    /// The shared-computer RPCs over a real mTLS channel, so each handler sees the peer's SVID.
    mod shared_computer {
        use std::sync::Arc;

        use guard_proto::computer::v1::computer_client::ComputerClient;
        use guard_proto::computer::v1::{
            AnswerSharedOfferRequest, GetSharedComputerRequest, ListSharedPackagesRequest,
            RestartSharedComputerRequest,
        };
        use service_kit::mtls::MtlsConfig;
        use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
        use tokio_stream::wrappers::TcpListenerStream;
        use tonic::transport::{Channel, Endpoint, Server};
        use tonic::{Code, Status};

        use super::USER;
        use crate::api::ComputerService;
        use crate::clock::FakeClock;
        use crate::driver::FakeDriver;
        use crate::lifecycle::Lifecycle;
        use crate::memory::MemStore;

        /// How many shared-computer RPCs there are.
        const SHARED_RPCS: usize = 4;
        /// The fake clock's start, in Unix seconds.
        const START: i64 = 1_000_000;

        fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
            let svid = ca.issue(uri);
            MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
        }

        /// Serves the service over an in-memory lifecycle on a loopback port.
        async fn serve() -> (TestCa, u16) {
            let ca = TestCa::new();
            let lifecycle = Lifecycle::new(
                Arc::new(MemStore::new()),
                Arc::new(FakeDriver::new()),
                Arc::new(FakeClock::new(START)),
                "img-1".into(),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = Server::builder()
                .tls_config(cfg(&ca, "spiffe://magnet.local/computer-runtime").server_tls())
                .unwrap()
                .add_service(ComputerService::new(Arc::new(lifecycle)).into_server())
                .serve_with_incoming(TcpListenerStream::new(listener));
            tokio::spawn(server);
            (ca, port)
        }

        fn client(ca: &TestCa, port: u16, uri: &str) -> ComputerClient<Channel> {
            let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
                .unwrap()
                .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
                .unwrap()
                .connect_lazy();
            ComputerClient::new(channel)
        }

        /// The status code each shared-computer RPC answers `c`; `OK` for an answer.
        async fn codes(mut c: ComputerClient<Channel>) -> [Code; SHARED_RPCS] {
            let user_id = || USER.to_owned();
            let get = GetSharedComputerRequest { user_id: user_id() };
            let restart = RestartSharedComputerRequest {
                user_id: user_id(),
                ..Default::default()
            };
            let list = ListSharedPackagesRequest { user_id: user_id() };
            let answer = AnswerSharedOfferRequest {
                user_id: user_id(),
                ..Default::default()
            };
            let code = |s: Status| s.code();
            [
                c.get_shared_computer(get)
                    .await
                    .map_or_else(code, |_| Code::Ok),
                c.restart_shared_computer(restart)
                    .await
                    .map_or_else(code, |_| Code::Ok),
                c.list_shared_packages(list)
                    .await
                    .map_or_else(code, |_| Code::Ok),
                c.answer_shared_offer(answer)
                    .await
                    .map_or_else(code, |_| Code::Ok),
            ]
        }

        #[tokio::test]
        async fn only_the_platform_api_gets_past_the_caller_check() {
            let (ca, port) = serve().await;
            let api = codes(client(&ca, port, "spiffe://magnet.local/platform-api")).await;
            // No shared VM: an empty read, no VM to restart; no package store configured.
            let no_packages = Code::Unavailable;
            assert_eq!(api, [Code::Ok, Code::NotFound, no_packages, no_packages]);
            for uri in [
                "spiffe://magnet.local/agent-runtime",
                "spiffe://magnet.local/agent-worker",
                "spiffe://magnet.local/policy-guard",
                "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAW",
                "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
            ] {
                let denied = codes(client(&ca, port, uri)).await;
                assert_eq!(denied, [Code::PermissionDenied; SHARED_RPCS], "{uri}");
            }
        }
    }
}

use std::sync::Arc;

use computer_runtime::api::ComputerService;
use computer_runtime::files::{FileActions, FileLimits, MemFiles, MemObjects};
use computer_runtime::settings::MemSettings;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{
    EnsureRunningRequest, GetStatusRequest, UpdateComputerSettingsRequest,
};
use token_verify::keys::KeyState;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::Channel;

use super::actions::{self, token_keys};
use super::pki::Pki;
use super::{Fixture, USER};

pub const AGENT2: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
pub const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
pub const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB2";

pub struct Env<F = Fixture> {
    pub pki: Pki,
    pub port: u16,
    pub fixture: F,
}

pub async fn serve() -> Env {
    let fixture = Fixture::new();
    fixture.store.add_agent(USER, AGENT2);
    fixture.store.add_agent(OTHER_USER, OTHER_AGENT);
    let service = ComputerService::new(fixture.lifecycle.clone()).with_keys(token_keys());
    spawn(service, fixture).await
}

pub async fn serve_actions(keys: Option<Arc<KeyState>>) -> Env<actions::Env<Fixture>> {
    let e = actions::env();
    let files = FileActions::new(
        e.actions.clone(),
        Arc::new(MemFiles::new()),
        Some(Arc::new(MemObjects::new())),
        e.lifecycle.control.clone(),
        e.f.clock.clone(),
        Arc::new(MemSettings::default()),
        FileLimits {
            agent_quota: 1 << 20,
            user_quota: 1 << 20,
        },
    );
    let mut service = ComputerService::new(e.lifecycle.clone()).with_files(Arc::new(files));
    if let Some(keys) = keys {
        service = service.with_keys(keys);
    }
    spawn(service, e).await
}

pub async fn spawn<F>(service: ComputerService, fixture: F) -> Env<F> {
    let pki = Pki::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = pki
        .server()
        .add_service(service.into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    Env { pki, port, fixture }
}

impl<F> Env<F> {
    pub fn client(&self, uri: &str) -> ComputerClient<Channel> {
        ComputerClient::new(self.pki.channel(self.port, uri))
    }

    pub fn worker(&self) -> ComputerClient<Channel> {
        self.client("spiffe://magnet.local/agent-worker")
    }
}

impl Env {
    pub fn api(&self) -> ComputerClient<Channel> {
        self.client("spiffe://magnet.local/platform-api")
    }
}

pub fn status(user: &str, agent: &str) -> GetStatusRequest {
    GetStatusRequest {
        user_id: user.into(),
        agent_id: agent.into(),
    }
}

pub fn ensure(user: &str, agent: &str) -> EnsureRunningRequest {
    EnsureRunningRequest {
        user_id: user.into(),
        agent_id: agent.into(),
    }
}

pub fn update(
    user: &str,
    agent: &str,
    (isolated, shared_enabled): (bool, bool),
    expected_version: i32,
) -> UpdateComputerSettingsRequest {
    UpdateComputerSettingsRequest {
        user_id: user.into(),
        agent_id: agent.into(),
        isolated,
        shared_enabled,
        expected_version,
        ..UpdateComputerSettingsRequest::default()
    }
}

use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime};

use super::*;
use crate::refresh::WallClock;
use crate::state::Clock;
use crate::vault::{CasWrite, StoredRefresh, VaultError};

/// Records the order of the deletes and the status call on one shared log.
#[derive(Default)]
struct Log(Mutex<Vec<&'static str>>);

impl Log {
    fn push(&self, what: &'static str) {
        self.0.lock().unwrap().push(what);
    }
}

#[tonic::async_trait]
impl CredentialVault for Log {
    async fn put(&self, _: &str, _: &str, _: &ApiKeyRecord) -> Result<(), VaultError> {
        Err(VaultError::Unavailable)
    }

    async fn delete(&self, _: &str, _: &str) -> Result<(), VaultError> {
        self.push("creds");
        Ok(())
    }
}

#[tonic::async_trait]
impl RefreshStore for Log {
    async fn put_refresh(&self, _: &str, _: &str, _: &RefreshRecord) -> Result<(), VaultError> {
        Err(VaultError::Unavailable)
    }

    async fn delete_refresh(&self, _: &str, _: &str) -> Result<(), VaultError> {
        self.push("refresh");
        Ok(())
    }

    async fn list_refresh(&self) -> Result<Vec<StoredRefresh>, VaultError> {
        Err(VaultError::Unavailable)
    }

    async fn cas_put_refresh(
        &self,
        _: &str,
        _: &str,
        _: &RefreshRecord,
        _: u64,
    ) -> Result<CasWrite, VaultError> {
        Err(VaultError::Unavailable)
    }

    async fn refresh_version(&self, _: &str, _: &str) -> Result<Option<u64>, VaultError> {
        Err(VaultError::Unavailable)
    }
}

#[tonic::async_trait]
impl RegistryStatus for Log {
    async fn set_status(&self, _: &str, _: &str, status: &str) -> Result<(), Status> {
        assert_eq!(status, REVOKED);
        self.push("registry");
        Ok(())
    }
}

struct Unused;

#[tonic::async_trait]
impl TokenExchange for Unused {
    async fn exchange(
        &self,
        _: &Provider,
        _: &str,
        _: &Secret,
        _: &Secret,
    ) -> Result<Refreshed, Status> {
        Err(Status::unimplemented("unused"))
    }
}

#[tonic::async_trait]
impl WriteFlag for Unused {
    async fn set_write_enabled(&self, _: &str, _: &str, _: bool) -> Result<(), Status> {
        Err(Status::unimplemented("unused"))
    }
}

#[tokio::test]
async fn revoke_deletes_the_refresh_record_then_the_credential_then_sets_the_status() {
    let log = Arc::new(Log::default());
    let backends = Backends {
        exchange: Arc::new(Unused),
        creds: log.clone(),
        refresh: log.clone(),
        registry: log.clone(),
        write_flag: Arc::new(Unused),
    };
    let config = FlowConfig {
        providers: std::collections::HashMap::default(),
        redirect_uri: "https://app.example.test/cb".into(),
    };
    let clock: Clock = Arc::new(Instant::now);
    let wall: WallClock = Arc::new(|| SystemTime::UNIX_EPOCH);
    let flow = Flow::new(config, backends, clock, wall);
    let req = OAuthFlowRevokeRequest {
        user_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV".into(),
        connection_id: "c1".into(),
    };
    flow.revoke_connection(req).await.unwrap();
    assert_eq!(*log.0.lock().unwrap(), ["refresh", "creds", "registry"]);
}

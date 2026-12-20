use std::io;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncWrite};

use super::DriverError;

pub const DAEMON_PORT: u32 = 4231;
pub const SYNC_PORT: u32 = 4241;
pub const EGRESS_PROXY_PORT: u32 = 4212;
pub const OBJECT_STORE_PORT: u32 = 4243;
pub const RELAY_PORTS: [u32; 3] = [SYNC_PORT, EGRESS_PROXY_PORT, OBJECT_STORE_PORT];

pub fn check_relay_port(port: u32) -> Result<(), DriverError> {
    if RELAY_PORTS.contains(&port) {
        Ok(())
    } else {
        Err(DriverError::new(format!("port {port} is not a relay port")))
    }
}

pub trait GuestStream: AsyncRead + AsyncWrite + Unpin + Send + 'static {}

impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> GuestStream for T {}

#[async_trait]
pub trait GuestTransport: Send + Sync + 'static {
    type Stream: GuestStream;
    type Listener: GuestListener<Stream = Self::Stream>;

    fn preflight(&self, _vm_id: &str) -> Result<(), DriverError> {
        Ok(())
    }

    async fn connect(&self, vm_id: &str, port: u32, timeout: Duration) -> io::Result<Self::Stream>;

    fn listen(&self, vm_id: &str, port: u32) -> Result<Self::Listener, DriverError>;
}

#[async_trait]
pub trait GuestListener: Send + 'static {
    type Stream: GuestStream;

    async fn accept(&mut self) -> io::Result<Self::Stream>;
}

#[cfg(test)]
#[path = "transport_contract.rs"]
pub(crate) mod contract;

#[cfg(test)]
#[path = "transport_fake_tests.rs"]
mod fake_tests;

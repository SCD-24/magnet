//! In-VM daemon of Agent VMs: health endpoint plus the mTLS-only `Desktop` gRPC service that
//! provisions per-agent users, desktops, VNC sockets and `/shared`, relays their VNC streams and
//! syncs `/shared` with the Computer Runtime.

pub mod api;
pub mod desktop;
pub mod error;
pub mod host;
pub mod shared;
pub mod stream;
pub mod sync;

//! In-VM daemon of Agent VMs: health endpoint plus the mTLS-only `Desktop` gRPC service that
//! provisions per-agent users, desktops, VNC sockets and `/shared`, relays their VNC streams and
//! syncs `/shared` with the Computer Runtime. Every agent input needs the Policy Guard's action
//! token, verified against keys signed by the key-set root key baked into the image.

pub mod api;
pub mod control;
pub mod desktop;
pub mod displays;
pub mod error;
pub mod host;
pub mod keys;
pub mod rfb;
pub mod shared;
pub mod stream;
pub mod sync;
pub mod token;

#[cfg(test)]
mod api_stream_tests;
#[cfg(test)]
mod keys_tests;
#[cfg(test)]
mod rfb_tests;

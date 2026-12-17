//! In-VM daemon of Agent VMs: health endpoint plus the mTLS-only `Desktop` gRPC service that
//! provisions per-agent users, desktops, VNC sockets and `/shared`, relays their VNC streams and
//! syncs `/shared` with the Computer Runtime. Every agent input needs the Policy Guard's action
//! token, verified against keys signed by the key-set root key baked into the image. In a
//! Firecracker VM every path in or out is a vsock port (see [`vsock`] and [`transport`]).

pub mod api;
mod api_interfaces;
mod api_repo_facts;
mod api_scratch;
mod api_util;
mod api_verify;
mod api_workspace;
pub mod browser_trust;
pub mod clock;
pub mod control;
pub mod desktop;
pub mod desktop_ready;
pub mod displays;
pub mod entropy;
pub mod error;
pub mod fakedns;
pub mod host;
pub mod install;
pub mod keys;
pub mod local_deb;
pub mod netsetup;
pub mod peer_uid;
pub mod pkg_change;
pub mod post_restore;
mod registry_net;
pub mod reinstall;
pub mod relay;
pub mod rfb;
pub mod shared;
pub mod shared_disk;
pub mod stream;
pub mod sync;
pub mod token;
pub mod transparent;
pub mod transparent_start;
pub mod transport;
pub mod trust;
mod ui_redact;
mod ui_tree;
pub mod vsock;

#[cfg(test)]
mod api_stream_tests;
#[cfg(test)]
mod clock_tests;
#[cfg(test)]
mod entropy_tests;
#[cfg(test)]
mod fakedns_tests;
#[cfg(test)]
mod install_task_tests;
#[cfg(test)]
mod install_tests;
#[cfg(test)]
mod keys_tests;
#[cfg(test)]
mod local_deb_tests;
#[cfg(test)]
mod netsetup_tests;
#[cfg(test)]
mod peer_uid_orig_tests;
#[cfg(test)]
mod peer_uid_tests;
#[cfg(test)]
mod pkg_change_tests;
#[cfg(test)]
mod post_restore_tests;
#[cfg(test)]
mod reinstall_tests;
#[cfg(test)]
mod relay_tests;
#[cfg(test)]
mod rfb_tests;
#[cfg(test)]
mod shared_disk_tests;
#[cfg(test)]
mod transparent_tests;
#[cfg(test)]
mod transport_tests;

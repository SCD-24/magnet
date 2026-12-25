#[path = "../common/mod.rs"]
mod common;

mod agent_release;
mod agent_release_pg;
mod control;
mod desktop;
mod desktop_relay;
mod driver_fake;
mod execute_wake;
mod files_write_confinement;
mod grpc;
mod grpc_erase;
mod grpc_execute;
mod grpc_home;
mod grpc_own;
mod grpc_scratch;
mod grpc_settings;
mod grpc_verify;
mod grpc_wakes;
mod grpc_workspace;
mod idle;
mod keys;
mod machine;
mod peer_issuer;
mod settings_pg;
mod shutdown;
mod stream;

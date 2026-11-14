//! Computer Runtime: lifecycle of the per-user shared VM and per-agent isolated VMs.

pub mod api;
pub mod clock;
pub mod config;
pub mod control;
pub mod desktop;
pub mod driver;
pub mod execute;
pub mod files;
pub mod idle;
pub mod keep_awake;
pub mod lifecycle;
pub mod machine;
pub mod memory;
pub mod packages;
pub mod pg;
pub mod presign;
pub mod programs;
pub mod release;
pub mod settings;
pub mod shared;
pub mod shared_path;
pub mod shutdown;
pub mod size;
pub mod store;
pub mod vm_programs;
pub mod wake;

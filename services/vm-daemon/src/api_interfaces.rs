//! The `ListInterfaces` handler: the names of the guest's network interfaces, for the real-boot
//! test that a guest has no network card (only `lo`). Read-only: it lists the directory names of
//! `/sys/class/net` and reads nothing else (no address, counter or file content). It takes no
//! Guard token; only the Computer Runtime may call it.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::path::Path;

use guard_proto::vmdaemon::v1::ListInterfacesResponse;
use tonic::{Response, Status};

/// Where the kernel lists the network interfaces, one directory entry each.
pub(crate) const SYS_CLASS_NET: &str = "/sys/class/net";
/// Most names answered; more are cut and `truncated` is set.
pub(crate) const MAX_NAMES: usize = 64;
/// Longest interface name: the kernel's `IFNAMSIZ` (16) less the terminating NUL. An entry longer
/// than this is not an interface name and is not listed.
const MAX_NAME_LEN: usize = 15;

/// The sorted interface names under `dir`, at most [`MAX_NAMES`]; `true` when there were more.
pub(crate) fn names_in(dir: &Path) -> std::io::Result<(Vec<String>, bool)> {
    let mut names = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if name.len() <= MAX_NAME_LEN {
            names.push(name);
        }
    }
    names.sort();
    let truncated = names.len() > MAX_NAMES;
    names.truncate(MAX_NAMES);
    Ok((names, truncated))
}

/// Answers the interface names of this guest.
pub(crate) async fn list_interfaces(
    dir: &'static str,
) -> Result<Response<ListInterfacesResponse>, Status> {
    let listed = tokio::task::spawn_blocking(move || names_in(Path::new(dir))).await;
    match listed {
        Ok(Ok((names, truncated))) => {
            Ok(Response::new(ListInterfacesResponse { names, truncated }))
        }
        Ok(Err(e)) => {
            tracing::error!(error = %e, "listing network interfaces failed");
            Err(Status::internal("interfaces_unreadable"))
        }
        Err(e) => {
            tracing::error!(error = %e, "listing network interfaces did not finish");
            Err(Status::internal("interfaces_unreadable"))
        }
    }
}

#[cfg(test)]
#[path = "api_interfaces_tests.rs"]
mod tests;

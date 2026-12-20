#![allow(clippy::result_large_err)]

use std::path::Path;

use guard_proto::vmdaemon::v1::ListInterfacesResponse;
use tonic::{Response, Status};

pub(crate) const SYS_CLASS_NET: &str = "/sys/class/net";
pub(crate) const MAX_NAMES: usize = 64;
const MAX_NAME_LEN: usize = 15;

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

//! Records the packages a successful `install_packages` action installed as approved. The
//! requested names are recorded, never their dependencies.

use std::sync::Arc;

use serde_json::Value;

use super::store::PackageStore;
use crate::desktop::AgentOutput;
use crate::execute::{ActionRequest, Input};
use crate::lifecycle::Lifecycle;

/// The desktop input kind of `install_packages`.
const INSTALL_KIND: &str = "install";

/// The desktop input kind of `exec_root`, whose installed `.deb`s are recorded.
const ROOT_KIND: &str = "exec_root";

/// Whether the daemon's install result reports `exit_code` 0. The daemon answers Ok with the
/// exit code even when apt failed, so an unreadable result counts as a failure.
fn exited_cleanly(output: &AgentOutput) -> bool {
    serde_json::from_slice::<Value>(&output.result)
        .is_ok_and(|v| v["exit_code"].as_i64() == Some(0))
}

/// Approves `input.args` for the requesting user when `input` is a clean install. A failed
/// write is logged (without any apt output) and never fails the action.
pub(crate) async fn record_install(
    store: &dyn PackageStore,
    req: &ActionRequest,
    input: &Input,
    output: &AgentOutput,
) {
    if !exited_cleanly(output) {
        return;
    }
    if input.kind == ROOT_KIND {
        return record_debs(store, req, output).await;
    }
    if input.kind != INSTALL_KIND {
        return;
    }
    if let Err(e) = store
        .approve(&req.user_id, &req.agent_id, &input.args)
        .await
    {
        tracing::warn!(error = %e, agent_id = %req.agent_id, "recording approved packages failed");
    }
}

/// Approves each `.deb` a clean `exec_root` installed. A failed write is logged (without the
/// path) and never fails the action.
async fn record_debs(store: &dyn PackageStore, req: &ActionRequest, output: &AgentOutput) {
    for deb in &output.installed_debs {
        if let Err(e) = store.approve_deb(&req.user_id, &req.agent_id, deb).await {
            tracing::warn!(error = %e, agent_id = %req.agent_id, package = %deb.package, "recording approved deb failed");
        }
    }
}

impl Lifecycle {
    /// Records installed packages as approved in `packages`; without it nothing is recorded.
    #[must_use]
    pub fn with_packages(mut self, packages: Arc<dyn PackageStore>) -> Self {
        self.packages = Some(packages);
        self
    }

    /// Runs [`record_install`] once an executed action's audit is durable.
    pub(crate) async fn record_packages(
        &self,
        req: &ActionRequest,
        input: &Input,
        output: &AgentOutput,
    ) {
        if let Some(store) = &self.packages {
            record_install(store.as_ref(), req, input, output).await;
        }
    }
}

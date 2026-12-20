use std::sync::Arc;

use serde_json::Value;

use super::store::PackageStore;
use crate::desktop::AgentOutput;
use crate::execute::{ActionRequest, Input};
use crate::lifecycle::Lifecycle;

const INSTALL_KIND: &str = "install";

const ROOT_KIND: &str = "exec_root";

fn exited_cleanly(output: &AgentOutput) -> bool {
    serde_json::from_slice::<Value>(&output.result)
        .is_ok_and(|v| v["exit_code"].as_i64() == Some(0))
}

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

async fn record_debs(store: &dyn PackageStore, req: &ActionRequest, output: &AgentOutput) {
    for deb in &output.installed_debs {
        if let Err(e) = store.approve_deb(&req.user_id, &req.agent_id, deb).await {
            tracing::warn!(error = %e, agent_id = %req.agent_id, package = %deb.package, "recording approved deb failed");
        }
    }
}

impl Lifecycle {
    #[must_use]
    pub fn with_packages(mut self, packages: Arc<dyn PackageStore>) -> Self {
        self.packages = Some(packages);
        self
    }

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

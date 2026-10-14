//! Temporal `SignalWorkflowExecution` client: delivers `approvalResolved` to a task workflow.

use std::collections::HashMap;
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::temporal::api::common::v1::{Payload, Payloads, WorkflowExecution};
use guard_proto::temporal::api::workflowservice::v1::workflow_service_client::WorkflowServiceClient;
use guard_proto::temporal::api::workflowservice::v1::SignalWorkflowExecutionRequest;
use serde_json::json;
use tonic::transport::{Channel, Endpoint};
use tonic::Code;

use super::{ClientError, WorkflowSignals};

/// Name of the approval signal (matches `runtime-contracts`).
pub const SIGNAL_APPROVAL_RESOLVED: &str = "approvalResolved";
/// Identity reported to Temporal.
const SIGNAL_IDENTITY: &str = "policy-guard";
/// Payload encoding metadata value for JSON.
const ENCODING_JSON: &[u8] = b"json/plain";

/// How often and how fast a failing signal is retried.
#[derive(Debug, Clone, Copy)]
pub struct Retry {
    /// Total attempts (at least one).
    pub attempts: u32,
    /// Pause between attempts.
    pub delay: Duration,
}

/// Retry policy used in production.
pub const DEFAULT_RETRY: Retry = Retry {
    attempts: 4,
    delay: Duration::from_millis(250),
};

/// Workflow id of a task (matches `runtime-contracts` `workflowIdFor`).
#[must_use]
pub fn workflow_id_for(task_id: &str) -> String {
    format!("task-{task_id}")
}

/// Builds the `approvalResolved` signal; `request_id` is the approval id for server-side dedup.
#[must_use]
pub fn signal_request(
    namespace: &str,
    task_id: &str,
    approval_id: &str,
    approved: bool,
) -> SignalWorkflowExecutionRequest {
    let body = json!({"approvalId": approval_id, "approved": approved});
    let payload = Payload {
        metadata: HashMap::from([("encoding".to_string(), ENCODING_JSON.to_vec())]),
        data: body.to_string().into_bytes(),
    };
    SignalWorkflowExecutionRequest {
        namespace: namespace.to_string(),
        workflow_execution: Some(WorkflowExecution {
            workflow_id: workflow_id_for(task_id),
            run_id: String::new(),
        }),
        signal_name: SIGNAL_APPROVAL_RESOLVED.to_string(),
        input: Some(Payloads {
            payloads: vec![payload],
        }),
        identity: SIGNAL_IDENTITY.to_string(),
        request_id: approval_id.to_string(),
    }
}

/// Lazily connecting Temporal frontend client.
#[derive(Clone)]
pub struct TemporalSignals {
    channel: Channel,
    namespace: String,
    retry: Retry,
}

impl TemporalSignals {
    /// Builds a lazy channel to the Temporal frontend at `address` (`host:port` or a URL).
    pub fn connect(address: &str, namespace: &str) -> Result<Self, ClientError> {
        let url = if address.contains("://") {
            address.to_string()
        } else {
            format!("http://{address}")
        };
        let channel = Endpoint::from_shared(url)
            .map_err(|e| ClientError::Unavailable(e.to_string()))?
            .connect_lazy();
        Ok(Self {
            channel,
            namespace: namespace.to_string(),
            retry: DEFAULT_RETRY,
        })
    }

    /// Replaces the retry policy.
    #[must_use]
    pub fn with_retry(mut self, retry: Retry) -> Self {
        self.retry = retry;
        self
    }
}

#[async_trait]
impl WorkflowSignals for TemporalSignals {
    async fn signal_approval(
        &self,
        task_id: &str,
        approval_id: &str,
        approved: bool,
    ) -> Result<(), ClientError> {
        let req = signal_request(&self.namespace, task_id, approval_id, approved);
        let mut last = String::new();
        for attempt in 0..self.retry.attempts.max(1) {
            if attempt > 0 && !self.retry.delay.is_zero() {
                tokio::time::sleep(self.retry.delay).await;
            }
            let mut client = WorkflowServiceClient::new(self.channel.clone());
            match client.signal_workflow_execution(req.clone()).await {
                Ok(_) => return Ok(()),
                // The workflow already finished (e.g. timed out): nothing to signal.
                Err(s) if s.code() == Code::NotFound => return Ok(()),
                Err(s) => last = format!("{:?}", s.code()),
            }
        }
        Err(ClientError::Unavailable(last))
    }
}

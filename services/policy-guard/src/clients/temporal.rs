//! Temporal `SignalWorkflowExecution` client: delivers `approvalResolved` to a task workflow.

use std::collections::HashMap;
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::temporal::api::common::v1::{Payload, Payloads, WorkflowExecution};
use guard_proto::temporal::api::workflowservice::v1::workflow_service_client::WorkflowServiceClient;
use guard_proto::temporal::api::workflowservice::v1::SignalWorkflowExecutionRequest;
use serde_json::json;
use tonic::transport::{Certificate, Channel, ClientTlsConfig, Endpoint, Identity};
use tonic::Code;

use super::payload_codec::PayloadKey;
use super::{ClientError, WorkflowSignals};
use crate::config::TemporalTls;

/// Name of the approval signal (matches `runtime-contracts`).
pub const SIGNAL_APPROVAL_RESOLVED: &str = "approvalResolved";
/// Identity reported to Temporal.
const SIGNAL_IDENTITY: &str = "policy-guard";
/// Payload encoding metadata value for JSON.
const ENCODING_JSON: &[u8] = b"json/plain";
/// Start of a PEM certificate block.
const PEM_CERT_MARKER: &[u8] = b"-----BEGIN CERTIFICATE-----";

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
/// With a `payload_key` the payload is encrypted like the TypeScript services' payloads
/// (`binary/encrypted`, #946) and bound to the target workflow (`encryption-aad: wf-v1`, step 6:
/// the associated data is `magnet/v1|<namespace>|<workflowId>`); without one it stays
/// `json/plain` (dev and Compose).
pub fn signal_request(
    namespace: &str,
    task_id: &str,
    approval_id: &str,
    approved: bool,
    payload_key: Option<&PayloadKey>,
) -> Result<SignalWorkflowExecutionRequest, ClientError> {
    let body = json!({"approvalId": approval_id, "approved": approved});
    let workflow_id = workflow_id_for(task_id);
    let mut payload = Payload {
        metadata: HashMap::from([("encoding".to_string(), ENCODING_JSON.to_vec())]),
        data: body.to_string().into_bytes(),
    };
    if let Some(key) = payload_key {
        // The error text names no secret; it is retried like any other signal failure.
        payload = key
            .encrypt_for_workflow(&payload, namespace, &workflow_id)
            .map_err(|e| ClientError::Unavailable(e.to_string()))?;
    }
    Ok(SignalWorkflowExecutionRequest {
        namespace: namespace.to_string(),
        workflow_execution: Some(WorkflowExecution {
            workflow_id,
            run_id: String::new(),
        }),
        signal_name: SIGNAL_APPROVAL_RESOLVED.to_string(),
        input: Some(Payloads {
            payloads: vec![payload],
        }),
        identity: SIGNAL_IDENTITY.to_string(),
        request_id: approval_id.to_string(),
    })
}

/// PEM material for the Temporal frontend mTLS connection.
#[derive(Clone)]
pub struct TemporalTlsMaterial {
    /// Client certificate chain in PEM.
    pub cert_pem: Vec<u8>,
    /// Client private key in PEM.
    pub key_pem: Vec<u8>,
    /// CA bundle in PEM the frontend's certificate must chain to.
    pub ca_pem: Vec<u8>,
    /// Name the frontend's certificate is verified for; `None` uses the address host.
    pub server_name: Option<String>,
}

impl std::fmt::Debug for TemporalTlsMaterial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TemporalTlsMaterial")
            .field("server_name", &self.server_name)
            .finish_non_exhaustive()
    }
}

impl TemporalTlsMaterial {
    /// Reads the PEM files named by `tls`; the error names the file that could not be read.
    pub fn read(tls: &TemporalTls) -> Result<Self, std::io::Error> {
        let read = |p: &std::path::Path| {
            std::fs::read(p).map_err(|e| {
                std::io::Error::new(e.kind(), format!("cannot read {}: {e}", p.display()))
            })
        };
        Ok(Self {
            cert_pem: read(&tls.cert)?,
            key_pem: read(&tls.key)?,
            ca_pem: read(&tls.ca)?,
            server_name: tls.server_name.clone(),
        })
    }
}

/// Lazily connecting Temporal frontend client.
#[derive(Clone)]
pub struct TemporalSignals {
    channel: Channel,
    namespace: String,
    retry: Retry,
    payload_key: Option<PayloadKey>,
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
            payload_key: None,
        })
    }

    /// Builds a lazy mTLS channel to the Temporal frontend at `address` (`host:port` means
    /// `https://host:port`), presenting the client certificate of `tls` and trusting only its
    /// CA. A plaintext `http://` address or unusable PEM material is an error, never a panic.
    pub fn connect_tls(
        address: &str,
        namespace: &str,
        tls: &TemporalTlsMaterial,
    ) -> Result<Self, ClientError> {
        let url = if address.contains("://") {
            address.to_string()
        } else {
            format!("https://{address}")
        };
        if !url
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
        {
            return Err(ClientError::Unavailable(
                "TEMPORAL_ADDRESS must be https:// (or have no scheme) when TEMPORAL_TLS_* is set"
                    .to_string(),
            ));
        }
        // tonic reads a CA bundle without certificates as an empty trust store; refuse it here
        // so a broken TEMPORAL_TLS_CA fails at startup rather than on every signal.
        if !tls
            .ca_pem
            .windows(PEM_CERT_MARKER.len())
            .any(|w| w == PEM_CERT_MARKER)
        {
            return Err(ClientError::Unavailable(
                "temporal tls: the CA bundle holds no PEM certificate".to_string(),
            ));
        }
        let mut config = ClientTlsConfig::new()
            .ca_certificate(Certificate::from_pem(&tls.ca_pem))
            .identity(Identity::from_pem(&tls.cert_pem, &tls.key_pem));
        if let Some(name) = &tls.server_name {
            config = config.domain_name(name.clone());
        }
        let channel = Endpoint::from_shared(url)
            .and_then(|e| e.tls_config(config))
            .map_err(|e| ClientError::Unavailable(format!("temporal tls: {e}")))?
            .connect_lazy();
        Ok(Self {
            channel,
            namespace: namespace.to_string(),
            retry: DEFAULT_RETRY,
            payload_key: None,
        })
    }

    /// Encrypts every signal payload with `key` (`TEMPORAL_PAYLOAD_KEY`, #946).
    #[must_use]
    pub fn with_payload_key(mut self, key: PayloadKey) -> Self {
        self.payload_key = Some(key);
        self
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
        let req = signal_request(
            &self.namespace,
            task_id,
            approval_id,
            approved,
            self.payload_key.as_ref(),
        )?;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> PayloadKey {
        PayloadKey::parse("k1:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=").unwrap()
    }

    #[test]
    fn without_a_key_the_signal_is_plain_json() {
        let req = signal_request("ns", "T1", "A1", true, None).unwrap();
        let p = &req.input.unwrap().payloads[0];
        assert_eq!(p.metadata["encoding"], b"json/plain".to_vec());
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&p.data).unwrap(),
            json!({"approvalId": "A1", "approved": true})
        );
    }

    #[test]
    fn with_a_key_the_signal_payload_is_encrypted_and_the_rest_is_unchanged() {
        let key = key();
        let req = signal_request("ns", "T1", "A1", false, Some(&key)).unwrap();
        assert_eq!(req.namespace, "ns");
        assert_eq!(req.signal_name, "approvalResolved");
        assert_eq!(req.request_id, "A1");
        assert_eq!(req.workflow_execution.unwrap().workflow_id, "task-T1");
        let payloads = req.input.unwrap().payloads;
        assert_eq!(payloads.len(), 1);
        let p = &payloads[0];
        assert_eq!(p.metadata["encoding"], b"binary/encrypted".to_vec());
        assert_eq!(p.metadata["encryption-key-id"], b"k1".to_vec());
        // Bound to the target workflow (#946 step 6): the Node codec needs the same one to decode.
        assert_eq!(p.metadata["encryption-aad"], b"wf-v1".to_vec());
        // The plaintext JSON must not show through. A bare "A1" would also match random
        // ciphertext bytes about once in 600 runs; the quoted value is four bytes, not two.
        let text = String::from_utf8_lossy(&p.data);
        assert!(!text.contains("approvalId") && !text.contains(r#""A1""#));
    }
}

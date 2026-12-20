use std::sync::Arc;
use std::time::Duration;

use guard_proto::guard::v1::ReportEgressGateModeRequest;
use tokio::time::{interval, timeout, MissedTickBehavior};
use tonic::Status;

use super::shadow::{GuardCheck, CHECK_TIMEOUT};
use super::GateMode;

pub const REPORT_EVERY: Duration = Duration::from_secs(10);

#[must_use]
pub fn reports_mode(mode: GateMode) -> bool {
    mode != GateMode::Off
}

#[tonic::async_trait]
pub trait GateReporter: Send + Sync {
    async fn report(&self, mode: &str) -> Result<(), Status>;
}

#[tonic::async_trait]
impl GateReporter for GuardCheck {
    async fn report(&self, mode: &str) -> Result<(), Status> {
        let req = ReportEgressGateModeRequest {
            gate_mode: mode.to_owned(),
        };
        self.client.clone().report_egress_gate_mode(req).await?;
        Ok(())
    }
}

async fn report_once(reporter: &dyn GateReporter, mode: GateMode) {
    let sent = timeout(CHECK_TIMEOUT, reporter.report(mode.as_str())).await;
    match sent {
        Err(_) => tracing::warn!(mode = mode.as_str(), "egress.gate_mode_report_timeout"),
        Ok(Err(status)) => {
            tracing::warn!(code = ?status.code(), "egress.gate_mode_report_failed");
        }
        Ok(Ok(())) => {}
    }
}

pub async fn run(reporter: Arc<dyn GateReporter>, mode: GateMode, every: Duration) {
    let mut ticks = interval(every);
    ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        ticks.tick().await;
        report_once(reporter.as_ref(), mode).await;
    }
}

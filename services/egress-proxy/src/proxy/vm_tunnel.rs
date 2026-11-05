//! One relayed CONNECT tunnel: what it holds, how it ends and its close line.

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use http::Request;
use hyper::body::Incoming;
use hyper::upgrade::Upgraded;
use hyper_util::rt::TokioIo;
use service_kit::pump::{pump, PumpCause, PumpEnd};
use tokio::net::TcpStream;
use tokio::sync::OwnedSemaphorePermit;

use crate::decision::emit_tunnel_closed;
use crate::vm::gate::{cut_signal, Watch};
use crate::vm::quota::{Metered, TunnelMeter, VmSlot};

/// A tunnel's log identity, its slot under the cap, its per-VM slot and, in
/// `enforce`, the recheck that can cut it.
pub(super) struct Tunnel {
    pub(super) host: String,
    pub(super) port: u16,
    pub(super) permit: OwnedSemaphorePermit,
    pub(super) slot: VmSlot,
    pub(super) watch: Option<Watch>,
}

/// `egress.tunnel_closed` cause for a tunnel cut by the per-VM byte budget.
const BUDGET_CAUSE: &str = "byte_budget";

fn cause_name(meter: &TunnelMeter, cause: PumpCause) -> &'static str {
    if let Some(cause) = meter.severed() {
        return cause;
    }
    if meter.was_cut() {
        return BUDGET_CAUSE;
    }
    match cause {
        PumpCause::AEof => "client_eof",
        PumpCause::BEof => "upstream_eof",
        PumpCause::Error => "error",
        PumpCause::Idle => "idle",
    }
}

pub(super) fn spawn_tunnel(
    req: Request<Incoming>,
    upstream: TcpStream,
    tunnel: Tunnel,
    idle: Duration,
) {
    let upgrade = hyper::upgrade::on(req);
    tokio::spawn(async move {
        let started = Instant::now();
        let Ok(upgraded) = upgrade.await else {
            tracing::debug!(host = %tunnel.host, "egress.tunnel_upgrade_failed");
            return;
        };
        relay(TokioIo::new(upgraded), upstream, tunnel, idle, started).await;
    });
}

async fn relay(
    client: TokioIo<Upgraded>,
    upstream: TcpStream,
    tunnel: Tunnel,
    idle: Duration,
    started: Instant,
) {
    let meter = Arc::new(TunnelMeter::new(tunnel.slot));
    let client = Metered::new(client, meter.clone());
    let pumping = pump(client, Metered::new(upstream, meter.clone()), Some(idle));
    let end = until_end_or_cut(pumping, tunnel.watch, &meter).await;
    drop(tunnel.permit);
    let ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let cause = cause_name(&meter, end.cause);
    emit_tunnel_closed(&tunnel.host, tunnel.port, end.up, end.down, ms, cause);
}

/// Runs the pump to its end; a cut severs the meter, which ends it with its counts.
async fn until_end_or_cut(
    pumping: impl Future<Output = PumpEnd>,
    watch: Option<Watch>,
    meter: &TunnelMeter,
) -> PumpEnd {
    tokio::pin!(pumping);
    tokio::select! {
        end = &mut pumping => end,
        cause = cut_signal(watch) => {
            meter.sever(cause);
            pumping.await
        }
    }
}

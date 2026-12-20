use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::time::{interval_at, sleep, sleep_until, timeout, Instant, MissedTickBehavior};

use crate::driver::DriverError;
use crate::store::{Pending, VmRow, VmStore};

use super::Lifecycle;

pub(crate) const DEADLINE_LEASES: u32 = 3;
const _: () = assert!(
    crate::driver::firecracker::grow::GROW_TIMEOUT_SECS
        < DEADLINE_LEASES as u64 * crate::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS.unsigned_abs()
);

pub(super) const SKEW_BUDGET: u64 = 2;

#[derive(Debug)]
pub(super) enum Fault {
    Driver(DriverError),
    Timeout,
    LeaseLost,
}

#[derive(Debug)]
pub(super) struct Leased {
    pub(super) row: VmRow,
    pub(super) unseen: Vec<Pending>,
    pub(super) done: Result<(), Fault>,
}

impl Leased {
    fn new(
        row: VmRow,
        mut unseen: Vec<Pending>,
        sending: Option<Pending>,
        done: Result<(), Fault>,
    ) -> Self {
        unseen.extend(sending);
        Self { row, unseen, done }
    }
}

enum Renewal {
    Landed(VmRow),
    Lost,
    Failed(Pending),
}

type InFlight = Pin<Box<dyn Future<Output = Renewal> + Send>>;

async fn renew(
    store: Arc<dyn VmStore>,
    row: VmRow,
    sent: Pending,
    mut unconfirmed: Vec<Pending>,
    wait: Duration,
) -> Renewal {
    let lost = match timeout(wait, store.claim(&row, Some(sent))).await {
        Ok(Ok(Some(renewed))) => return Renewal::Landed(renewed),
        Ok(Ok(None)) if unconfirmed.is_empty() => return Renewal::Lost,
        Ok(Ok(None)) => true,
        Ok(Err(e)) => {
            tracing::error!(error = %e, vm_id = %row.id, op = sent.op.as_str(), "vm lease not renewed");
            false
        }
        Err(_) => {
            tracing::error!(vm_id = %row.id, op = sent.op.as_str(), "vm lease renewal timed out");
            false
        }
    };
    if !lost {
        unconfirmed.push(sent);
    }
    match timeout(wait, store.get_by_id(&row.user_id, &row.id)).await {
        Ok(Ok(Some(current)))
            if current.version == row.version + 1
                && current.pending.is_some_and(|p| unconfirmed.contains(&p)) =>
        {
            Renewal::Landed(current)
        }
        _ if lost => Renewal::Lost,
        _ => Renewal::Failed(sent),
    }
}

impl Lifecycle {
    fn lease(&self) -> Duration {
        Duration::from_secs(u64::try_from(self.claim_timeout).unwrap_or(1).max(1))
    }

    fn margin(&self) -> Duration {
        let sixth = u64::try_from(self.claim_timeout / 6).unwrap_or(0);
        Duration::from_secs(sixth.max(1 + SKEW_BUDGET))
    }

    pub(super) fn stop_at(&self, held_until: i64) -> Instant {
        let at = Instant::now();
        let left = held_until.saturating_sub(self.clock.now_secs());
        let left = Duration::from_secs(u64::try_from(left).unwrap_or(0))
            .min(self.lease() * (DEADLINE_LEASES + 1));
        at + left.saturating_sub(self.margin())
    }

    pub(super) async fn leased<F>(&self, claimed: VmRow, call: F) -> Leased
    where
        F: Future<Output = Result<(), DriverError>>,
    {
        let lease = self.lease();
        let period = (lease / 3).max(Duration::from_millis(1));
        let mut ticker = interval_at(Instant::now() + period, period);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let deadline = sleep(lease * DEADLINE_LEASES);
        let pending = claimed.pending;
        let mut held_until = pending.map_or(i64::MAX, |p| p.until);
        let stop = sleep_until(self.stop_at(held_until));
        tokio::pin!(call, deadline, stop);
        let mut row = claimed;
        let mut renewal: Option<InFlight> = None;
        let mut unconfirmed: Vec<Pending> = Vec::new();
        let mut sending: Option<Pending> = None;
        loop {
            tokio::select! {
                biased;
                done = &mut call => {
                    if let (true, Some(in_flight)) = (done.is_ok(), renewal.take()) {
                        tokio::select! {
                            biased;
                            () = &mut stop, if pending.is_some() => {}
                            renewed = in_flight => {
                                sending = None;
                                match renewed {
                                    Renewal::Landed(current) => {
                                        unconfirmed.clear();
                                        row = current;
                                    }
                                    Renewal::Lost => {}
                                    Renewal::Failed(sent) => unconfirmed.push(sent),
                                }
                            }
                        }
                    }
                    return Leased::new(row, unconfirmed, sending, done.map_err(Fault::Driver));
                }
                () = &mut deadline => {
                    return Leased::new(row, unconfirmed, sending, Err(Fault::Timeout));
                }
                () = &mut stop, if pending.is_some() => {
                    tracing::error!(vm_id = %row.id, held_until, "vm lease not renewed in time: driver call stopped");
                    return Leased::new(row, unconfirmed, sending, Err(Fault::LeaseLost));
                }
                renewed = async {
                    match renewal.as_mut() {
                        Some(r) => r.await,
                        None => std::future::pending().await,
                    }
                }, if renewal.is_some() => {
                    renewal = None;
                    sending = None;
                    match renewed {
                        Renewal::Landed(current) => {
                            held_until = current.pending.map_or(held_until, |p| p.until);
                            stop.as_mut().reset(self.stop_at(held_until));
                            unconfirmed.clear();
                            row = current;
                        }
                        Renewal::Lost => {
                            tracing::warn!(vm_id = %row.id, "vm lease lost: the row moved on; driver call stopped");
                            return Leased::new(row, unconfirmed, None, Err(Fault::LeaseLost));
                        }
                        Renewal::Failed(sent) => unconfirmed.push(sent),
                    }
                }
                _ = ticker.tick(), if renewal.is_none() => {
                    let Some(p) = pending else { continue };
                    let now = self.clock.now_secs();
                    if now >= held_until - i64::try_from(self.margin().as_secs()).unwrap_or(1) {
                        tracing::error!(vm_id = %row.id, held_until, "vm lease about to expire: driver call stopped");
                        return Leased::new(row, unconfirmed, None, Err(Fault::LeaseLost));
                    }
                    let sent = self.claim_until(p.op, now);
                    sending = Some(sent);
                    renewal = Some(Box::pin(renew(
                        self.store.clone(),
                        row.clone(),
                        sent,
                        unconfirmed.clone(),
                        period,
                    )));
                }
            }
        }
    }
}

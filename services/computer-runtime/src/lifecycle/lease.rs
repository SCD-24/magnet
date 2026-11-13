//! Driver calls under a lease: the holder renews its claim while the call runs, stops the call
//! before its lease expires on its own clock, and abandons the call at a hard deadline (see the
//! policy in the `lifecycle` module doc).

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::time::{interval_at, sleep, sleep_until, timeout, Instant, MissedTickBehavior};

use crate::driver::DriverError;
use crate::store::{Pending, VmRow, VmStore};

use super::Lifecycle;

/// How many claim timeouts a driver call may run before it is abandoned. Above one, so a live
/// holder's call may outlast a single lease (it renews); bounded, so a hung call cannot hold a
/// VM (or the idle loop) forever.
pub(crate) const DEADLINE_LEASES: u32 = 3;
// Growing a volume ends well inside the deadline of the boot it is part of, at the default lease;
// at a shorter lease the grow is cut to fit (`grow::grow_budget`).
const _: () = assert!(
    crate::driver::firecracker::grow::GROW_TIMEOUT_SECS
        < DEADLINE_LEASES as u64 * crate::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS.unsigned_abs()
);

/// Seconds of the lease margin set aside, on top of the second that whole-second claim
/// deadlines cost, for clock skew between replicas (another replica's clock may run ahead of
/// the holder's and see the claim expire early) and for the holder's own lateness (a timer that
/// fires late, a scheduler that runs the task late).
pub(super) const SKEW_BUDGET: u64 = 2;

/// Why a leased driver call did not succeed.
#[derive(Debug)]
pub(super) enum Fault {
    /// The driver answered with an error.
    Driver(DriverError),
    /// The call passed its deadline and was abandoned.
    Timeout,
    /// The holder could no longer hold its lease (a renewal lost to another writer, or no
    /// renewal landed before `held_until - margin`), so the call was dropped.
    LeaseLost,
}

/// How a leased driver call ended.
#[derive(Debug)]
pub(super) struct Leased {
    /// The last row the holder saw itself hold: its final write CASes on this version.
    pub(super) row: VmRow,
    /// The claims of the renewals the holder sent but never saw land (failed, or in flight
    /// when the call ended): any of them may still have landed, and a row carrying one is
    /// still the holder's.
    pub(super) unseen: Vec<Pending>,
    /// The call's outcome.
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

/// What one renewal attempt found.
enum Renewal {
    /// The holder's claim was renewed; this is the row it now holds.
    Landed(VmRow),
    /// Another writer moved the row on: the lease is gone.
    Lost,
    /// Nothing is known to have landed (the store erred or did not answer in time); this is
    /// the claim that was sent, in case it landed after all.
    Failed(Pending),
}

type InFlight = Pin<Box<dyn Future<Output = Renewal> + Send>>;

/// Renews the claim on `row` to `sent` (CAS on its version). A write that erred or timed out
/// may still have landed, as may an earlier unconfirmed renewal (`unconfirmed`, all CAS'd on
/// the same version): the row is re-read, and when it is exactly one of those writes (version
/// one above ours, that claim) it is adopted as `Landed`.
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
    /// The lease length: how long a claim lives without renewal.
    fn lease(&self) -> Duration {
        Duration::from_secs(u64::try_from(self.claim_timeout).unwrap_or(1).max(1))
    }

    /// How long before its lease expires the holder stops: a sixth of the lease, and at least
    /// `1 + SKEW_BUDGET` seconds. The holder reads whole seconds, so the time it computes as
    /// left on its claim may be up to a second more than is really left: one second of the
    /// margin pays for that. `SKEW_BUDGET` covers clock skew between the holder and whoever may
    /// take an expired claim over, and the holder's own timer and scheduler lateness. The margin
    /// stays below a renewal period, so one failed renewal is retried before the holder gives
    /// up: at `MIN_VM_CLAIM_TIMEOUT_SECS` (12 s) the margin is max(2, 3) = 3 s against a period
    /// of 4 s; at the default 300 s it is max(50, 3) = 50 s against 100 s.
    fn margin(&self) -> Duration {
        let sixth = u64::try_from(self.claim_timeout / 6).unwrap_or(0);
        Duration::from_secs(sixth.max(1 + SKEW_BUDGET))
    }

    /// The instant at which a holder whose claim lasts until `held_until` must stop (never
    /// later than just past the deadline, which ends the call first).
    ///
    /// The instant is sampled before the wall clock: the whole seconds left are then counted
    /// from a wall reading no earlier than that instant, so a second boundary between the two
    /// reads can only shorten the time left, never lengthen it. The whole-second reading is at
    /// most a second behind the real wall time at the instant, so the stop lands at least
    /// `margin - 1 s` (`SKEW_BUDGET` or more) before `held_until` on the holder's clock.
    pub(super) fn stop_at(&self, held_until: i64) -> Instant {
        let at = Instant::now();
        let left = held_until.saturating_sub(self.clock.now_secs());
        let left = Duration::from_secs(u64::try_from(left).unwrap_or(0))
            .min(self.lease() * (DEADLINE_LEASES + 1));
        at + left.saturating_sub(self.margin())
    }

    /// Runs `call` while holding the claim on `claimed`.
    ///
    /// Renewal: every third of `claim_timeout` the claim is renewed to `claim_timeout` from
    /// now, by a CAS on the row's version: it lands only while the stored row is exactly the
    /// one this holder last wrote, and it bumps the version, so the returned row is the one the
    /// final write must CAS on. A renewal runs beside the call (never blocking it or the
    /// deadline) and is given one renewal period to answer. A renewal that errs or times out
    /// re-reads the row and adopts it when that write landed after all.
    ///
    /// Holding: `held_until` is the deadline of the last claim that actually landed. The holder
    /// stops at `held_until - margin` on its own clock, before anyone may take the claim over,
    /// and stops at once when a renewal finds the row moved on: in both cases the call is
    /// dropped and `Fault::LeaseLost` returned. So a claim expires only when its holder is
    /// dead, hung, or has itself stopped.
    ///
    /// Deadline: at `DEADLINE_LEASES * claim_timeout` the call is abandoned (dropped) and
    /// `Fault::Timeout` returned.
    ///
    /// Every exit (success, driver error, deadline, lease lost) returns, with the outcome,
    /// every renewal sent but never seen to land (failed, or in flight at the exit). A call
    /// that succeeds while a renewal is in flight first waits for that renewal's answer (no
    /// longer than its own timeouts, and never past the stop), so its final write usually
    /// CASes on the row the renewal left.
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
        // The claim of the renewal in flight, if any.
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

//! How long an answered offer's reinstall may run, and what an offer still installing past that
//! becomes: its reinstall is taken as abandoned (the runtime restarted or the task died), and
//! the offer is finished with every name not yet recorded failed as `interrupted`, so the VM
//! can be offered again.

use std::collections::HashSet;

use super::store::{FailedPackage, Offer, OfferResult, OfferStatus};
use crate::desktop::{REINSTALL_DEADLINE_S, REINSTALL_PACKAGES_PER_CALL};

/// Seconds before the first retry of a reinstall the daemon refused as busy; doubles per retry.
pub const BUSY_BASE_DELAY_S: u64 = 30;
/// Most reinstall calls per chunk while the daemon answers busy.
pub const BUSY_ATTEMPTS: u32 = 5;
/// Longest total wait of one chunk's busy retries: 30 × (1 + 2 + 4 + 8) = 450 s. A busy
/// refusal answers at once, so the calls themselves add nothing that matters.
const BUSY_WAIT_S: u64 = BUSY_BASE_DELAY_S * ((1 << (BUSY_ATTEMPTS - 1)) - 1);
/// Slack for the dials and store writes around the daemon calls.
const ABANDON_SLACK_S: u64 = 300;
/// Failure reason of every name an abandoned reinstall left unrecorded.
pub const REASON_INTERRUPTED: &str = "interrupted";

/// Seconds after its answer that an offer of `packages` names counts as abandoned: one chunk
/// of [`REINSTALL_PACKAGES_PER_CALL`] names per call, each at worst its busy waits plus its call
/// deadline, plus slack. For 10 names: 1 × (450 + 6930) + 300 = 7680 s.
#[must_use]
pub fn abandon_after_secs(packages: usize) -> i64 {
    let chunks = packages.div_ceil(REINSTALL_PACKAGES_PER_CALL).max(1);
    let per_chunk = BUSY_WAIT_S + REINSTALL_DEADLINE_S;
    let secs = u64::try_from(chunks).map_or(u64::MAX, |c| c.saturating_mul(per_chunk));
    i64::try_from(secs.saturating_add(ABANDON_SLACK_S)).unwrap_or(i64::MAX)
}

/// The result to finish `offer` with when, at `now` (unix seconds), it is installing and was
/// answered longer than [`abandon_after_secs`] ago; `None` otherwise.
#[must_use]
pub fn abandoned(offer: &Offer, now: i64) -> Option<OfferResult> {
    let answered = offer.answered_at?;
    let late = now.saturating_sub(answered) > abandon_after_secs(offer.packages.len());
    (offer.status == OfferStatus::Installing && late).then(|| interrupted(offer))
}

/// `offer`'s recorded result, plus every offered name it does not mention, failed as
/// [`REASON_INTERRUPTED`].
fn interrupted(offer: &Offer) -> OfferResult {
    let mut result = offer.result.clone().unwrap_or_default();
    let failed = result.failed.iter().map(|f| &f.package);
    let recorded: HashSet<&String> = result.installed.iter().chain(failed).collect();
    let rest: Vec<FailedPackage> = offer
        .packages
        .iter()
        .filter(|p| !recorded.contains(p))
        .map(|p| FailedPackage {
            package: p.clone(),
            reason: REASON_INTERRUPTED.to_owned(),
        })
        .collect();
    result.failed.extend(rest);
    result
}

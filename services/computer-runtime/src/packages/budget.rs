use std::collections::HashSet;

use super::store::{FailedPackage, Offer, OfferResult, OfferStatus};
use crate::desktop::{REINSTALL_DEADLINE_S, REINSTALL_PACKAGES_PER_CALL};

pub const BUSY_BASE_DELAY_S: u64 = 30;
pub const BUSY_ATTEMPTS: u32 = 5;
const BUSY_WAIT_S: u64 = BUSY_BASE_DELAY_S * ((1 << (BUSY_ATTEMPTS - 1)) - 1);
const ABANDON_SLACK_S: u64 = 300;
pub const REASON_INTERRUPTED: &str = "interrupted";

#[must_use]
pub fn abandon_after_secs(packages: usize) -> i64 {
    let chunks = packages.div_ceil(REINSTALL_PACKAGES_PER_CALL).max(1);
    let per_chunk = BUSY_WAIT_S + REINSTALL_DEADLINE_S;
    let secs = u64::try_from(chunks).map_or(u64::MAX, |c| c.saturating_mul(per_chunk));
    i64::try_from(secs.saturating_add(ABANDON_SLACK_S)).unwrap_or(i64::MAX)
}

#[must_use]
pub fn abandoned(offer: &Offer, now: i64) -> Option<OfferResult> {
    let answered = offer.answered_at?;
    let late = now.saturating_sub(answered) > abandon_after_secs(offer.packages.len());
    (offer.status == OfferStatus::Installing && late).then(|| interrupted(offer))
}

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

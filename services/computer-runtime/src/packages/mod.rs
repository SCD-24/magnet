//! Per-user approved packages and the reinstall offers made when a VM comes up missing some.
//! Only [`PackageStore::approve`] adds approved rows; an offer installs nothing until the user
//! answers it.

mod budget;
mod mem;
#[cfg(test)]
mod mem_local_tests;
mod offer;
mod record;
#[cfg(test)]
mod record_tests;
mod settle;
mod store;

pub use budget::{
    abandon_after_secs, abandoned, BUSY_ATTEMPTS, BUSY_BASE_DELAY_S, REASON_INTERRUPTED,
};
pub use mem::PackagesMem;
pub(crate) use offer::OfferCheck;
pub(crate) use settle::{OfferGate, OfferHold};
pub use store::{
    ApprovedPackage, DebEntry, FailedPackage, LocalDeb, Offer, OfferResult, OfferStatus,
    PackageSource, PackageStore, EVENT_OFFER_OPENED, EVENT_REINSTALLED, EVENT_REINSTALL_FAILED,
};

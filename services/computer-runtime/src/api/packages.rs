use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use guard_proto::computer::v1::{
    AnswerOfferRequest, AnswerOfferResponse, ApprovedPackage as PbApproved, ForgetPackageRequest,
    ForgetPackageResponse, ListPackagesRequest, ListPackagesResponse, Offer as PbOffer,
    PackageFailure, SetPackageSettingsRequest, SetPackageSettingsResponse,
};
use tokio::task::JoinHandle;
use tonic::{Request, Response, Status};

use super::auth::{authorize, ids, user_id};
use super::ComputerService;
use crate::config::IdleTimers;
use crate::machine::VmKind;
use crate::packages::{
    ApprovedPackage, FailedPackage, Offer, OfferResult, OfferStatus, PackageStore,
    BUSY_BASE_DELAY_S,
};
use crate::presign::rfc3339;
use crate::store::{StoreError, VmKey, VmRow};

#[path = "packages_reinstall.rs"]
pub(crate) mod reinstall;

use reinstall::{activity_interval, failed, Reinstaller};

const BUSY_BASE_DELAY: Duration = Duration::from_secs(BUSY_BASE_DELAY_S);
const REASON_ANSWER: &str = "answer_failed";
const NAME_MIN: usize = 2;
const NAME_MAX: usize = 63;
const OFFER_NOT_PENDING: &str = "offer_not_pending";

#[cfg(test)]
#[path = "packages_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "packages_shared_tests.rs"]
mod shared_tests;

fn not_pending() -> Status {
    Status::failed_precondition(OFFER_NOT_PENDING)
}

fn answered(status: OfferStatus) -> AnswerOfferResponse {
    AnswerOfferResponse {
        status: status.as_str().to_owned(),
    }
}

fn offer_not_found() -> Status {
    Status::not_found("offer_not_found")
}

fn valid_name(name: &str) -> bool {
    let lower_or_digit = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let mut chars = name.chars();
    (NAME_MIN..=NAME_MAX).contains(&name.len())
        && chars.next().is_some_and(lower_or_digit)
        && chars.all(|c| lower_or_digit(c) || "+.-".contains(c))
}

fn approved_of(a: ApprovedPackage) -> PbApproved {
    PbApproved {
        name: a.package,
        approved_at: rfc3339(a.approved_at),
        source: a.source.as_str().to_owned(),
    }
}

fn failure_of(f: FailedPackage) -> PackageFailure {
    PackageFailure {
        package: f.package,
        reason: f.reason,
    }
}

fn offer_of(o: Offer) -> PbOffer {
    let result = o.result.unwrap_or_default();
    PbOffer {
        id: o.id,
        packages: o.packages,
        status: o.status.as_str().to_owned(),
        created_at: rfc3339(o.created_at),
        installed: result.installed,
        failed: result.failed.into_iter().map(failure_of).collect(),
    }
}

fn check_answer(offer: &Offer, reinstall: &[String], forget: &[String]) -> Result<(), Status> {
    let offered: HashSet<&str> = offer.packages.iter().map(String::as_str).collect();
    let subset = |names: &[String]| names.iter().all(|n| offered.contains(n.as_str()));
    if !subset(reinstall) || !subset(forget) {
        return Err(Status::invalid_argument(
            "names must be packages of the offer",
        ));
    }
    let kept: HashSet<&str> = reinstall.iter().map(String::as_str).collect();
    if forget.iter().any(|n| kept.contains(n.as_str())) {
        return Err(Status::invalid_argument(
            "reinstall and forget must not overlap",
        ));
    }
    Ok(())
}

async fn still_approved(
    store: &dyn PackageStore,
    user_id: &str,
    names: &[String],
) -> Result<Vec<String>, Status> {
    let approved: HashSet<String> = store
        .approved(user_id)
        .await?
        .into_iter()
        .map(|a| a.package)
        .collect();
    let mut seen = HashSet::new();
    let kept = names
        .iter()
        .filter(|n| approved.contains(*n) && seen.insert(*n));
    Ok(kept.cloned().collect())
}

async fn forget_all(store: &dyn PackageStore, r: &AnswerOfferRequest) -> Result<(), StoreError> {
    for name in &r.forget {
        store.forget(&r.user_id, name).await?;
    }
    Ok(())
}

async fn forget_or_finish(
    store: &dyn PackageStore,
    r: &AnswerOfferRequest,
    names: &[String],
) -> Result<(), Status> {
    let Err(e) = forget_all(store, r).await else {
        return Ok(());
    };
    let result = failed(names, REASON_ANSWER);
    if let Err(finish) = store.finish_offer(&r.user_id, &r.offer_id, &result).await {
        tracing::warn!(offer_id = %r.offer_id, error = %finish, "package offer not finished");
    }
    Err(e.into())
}

impl ComputerService {
    #[must_use]
    pub fn with_idle(mut self, timers: IdleTimers) -> Self {
        self.pause_after = timers.pause_after;
        self
    }

    fn package_store(&self) -> Result<Arc<dyn PackageStore>, Status> {
        let store = self.lifecycle.packages.clone();
        store.ok_or_else(|| Status::unavailable("packages_unavailable"))
    }

    async fn vm_of(&self, key: &VmKey) -> Result<Option<VmRow>, Status> {
        Ok(self.lifecycle.store.get(key).await?)
    }

    async fn agent_vm(&self, user: &str, agent: &str) -> Result<VmKey, Status> {
        Ok(self.lifecycle.place(user, agent).await?.key)
    }

    pub(super) async fn list_packages_of(
        &self,
        request: Request<ListPackagesRequest>,
    ) -> Result<Response<ListPackagesResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        self.package_list(&r.user_id, &r.agent_id)
            .await
            .map(Response::new)
    }

    async fn package_list(&self, user: &str, agent: &str) -> Result<ListPackagesResponse, Status> {
        self.package_store()?;
        self.package_list_of(&self.agent_vm(user, agent).await?)
            .await
    }

    pub(super) async fn package_list_of(
        &self,
        key: &VmKey,
    ) -> Result<ListPackagesResponse, Status> {
        let store = self.package_store()?;
        let user = key.user_id.as_str();
        let vm = self.vm_of(key).await?;
        let offer = match vm {
            Some(row) => store.offer_for_vm(user, &row.id).await?,
            None => None,
        };
        let approved = store.approved(user).await?;
        Ok(ListPackagesResponse {
            approved: approved.into_iter().map(approved_of).collect(),
            offer: offer.map(offer_of),
            shared: matches!(key.kind, VmKind::Shared),
            auto_reinstall: store.auto_reinstall(user).await?,
        })
    }

    pub(super) async fn answer_offer_of(
        &self,
        request: Request<AnswerOfferRequest>,
    ) -> Result<Response<AnswerOfferResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        ids(&r.user_id, &r.agent_id)?;
        let (status, _detached) = self.answer(&r, BUSY_BASE_DELAY).await?;
        Ok(Response::new(answered(status)))
    }

    pub(super) async fn answer_detached(
        &self,
        key: &VmKey,
        r: &AnswerOfferRequest,
    ) -> Result<AnswerOfferResponse, Status> {
        let (status, _detached) = self.answer_at(key, r, BUSY_BASE_DELAY).await?;
        Ok(answered(status))
    }

    async fn answer(
        &self,
        r: &AnswerOfferRequest,
        base_delay: Duration,
    ) -> Result<(OfferStatus, Option<JoinHandle<()>>), Status> {
        self.package_store()?;
        let key = self.agent_vm(&r.user_id, &r.agent_id).await?;
        self.answer_at(&key, r, base_delay).await
    }

    async fn answer_at(
        &self,
        key: &VmKey,
        r: &AnswerOfferRequest,
        base_delay: Duration,
    ) -> Result<(OfferStatus, Option<JoinHandle<()>>), Status> {
        let store = self.package_store()?;
        let offer = self.pending_offer(store.as_ref(), key, r).await?;
        let names = still_approved(store.as_ref(), &r.user_id, &r.reinstall).await?;
        let started = store.start_offer(&r.user_id, &offer.id).await?;
        started.ok_or_else(not_pending)?;
        forget_or_finish(store.as_ref(), r, &names).await?;
        if names.is_empty() {
            let empty = OfferResult::default();
            store.finish_offer(&r.user_id, &offer.id, &empty).await?;
            return Ok((OfferStatus::Done, None));
        }
        let job = Reinstaller::new(store, self.lifecycle.clone(), key.clone(), offer, names)
            .with_activity(activity_interval(self.pause_after));
        Ok((OfferStatus::Installing, Some(job.spawn(base_delay))))
    }

    async fn pending_offer(
        &self,
        store: &dyn PackageStore,
        key: &VmKey,
        r: &AnswerOfferRequest,
    ) -> Result<Offer, Status> {
        let vm = self.vm_of(key).await?;
        let row = vm.ok_or_else(offer_not_found)?;
        let latest = store.offer_for_vm(&r.user_id, &row.id).await?;
        let offer = latest
            .filter(|o| o.id == r.offer_id)
            .ok_or_else(offer_not_found)?;
        if offer.status != OfferStatus::Pending {
            return Err(not_pending());
        }
        check_answer(&offer, &r.reinstall, &r.forget)?;
        Ok(offer)
    }

    pub(super) async fn forget_package_of(
        &self,
        request: Request<ForgetPackageRequest>,
    ) -> Result<Response<ForgetPackageResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        user_id(&r.user_id)?;
        self.forget(&r.user_id, &r.name).await?;
        Ok(Response::new(ForgetPackageResponse {}))
    }

    async fn forget(&self, user: &str, name: &str) -> Result<(), Status> {
        if !valid_name(name) {
            return Err(Status::invalid_argument(
                "name must be a Debian package name",
            ));
        }
        if self.package_store()?.forget(user, name).await? {
            Ok(())
        } else {
            Err(Status::not_found("package_not_approved"))
        }
    }

    pub(super) async fn set_package_settings_of(
        &self,
        request: Request<SetPackageSettingsRequest>,
    ) -> Result<Response<SetPackageSettingsResponse>, Status> {
        authorize(&request)?;
        let r = request.into_inner();
        user_id(&r.user_id)?;
        let auto_reinstall = self
            .set_auto_reinstall(&r.user_id, r.auto_reinstall)
            .await?;
        Ok(Response::new(SetPackageSettingsResponse { auto_reinstall }))
    }

    async fn set_auto_reinstall(&self, user: &str, on: bool) -> Result<bool, Status> {
        let store = self.package_store()?;
        store.set_auto_reinstall(user, on).await?;
        Ok(store.auto_reinstall(user).await?)
    }
}

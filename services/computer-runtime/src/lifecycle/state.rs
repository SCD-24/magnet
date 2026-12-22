use tonic::Status;

use crate::machine::{next, Transition, VmKind, VmState};
use crate::store::{NewVm, VmKey, VmOp, VmRow};

use super::erase::erasure_running;
use super::fence::Settle;
use super::lease::{Fault, Leased};
use super::ready::BringUp;
use super::{
    conflict, driver_status, shutting_down, vm_busy, Lifecycle, MAX_ATTEMPTS, REASON_TIMEOUT,
};

impl Lifecycle {
    pub async fn ensure_running(&self, key: &VmKey) -> Result<VmRow, Status> {
        if self.is_shutting_down() {
            return Err(shutting_down());
        }
        let wants_shared = self.wants_shared(key).await?;
        for _ in 0..MAX_ATTEMPTS {
            let now = self.clock.now_secs();
            let Some(row) = self.store.get(key).await? else {
                next(None, Transition::Create)?;
                let Some(created) = self.create_unless_erasing(key, wants_shared, now).await?
                else {
                    continue;
                };
                let started = self.cold_boot(created, BringUp::Start).await;
                return self.complete_start(started).await;
            };
            if let Some(renewed) = self.renew_if_due(key, &row).await? {
                return Ok(renewed);
            }
            if let Some(rebuilt) = self.reset_if_stale(key, &row).await? {
                return Ok(rebuilt);
            }
            match (row.state, row.pending) {
                (VmState::Starting, Some(p)) if p.live(now) => return Ok(row),
                (VmState::Starting, None) if row.last_active_at > now - self.claim_timeout => {
                    return Ok(row);
                }
                (VmState::Starting, p) => {
                    let op = p.map_or(VmOp::Start, |p| p.op);
                    let Some(claimed) = self
                        .store
                        .claim(&row, Some(self.claim_until(op, now)))
                        .await?
                    else {
                        continue;
                    };
                    let how = if op == VmOp::Reset {
                        BringUp::UNSYNCED_RESET
                    } else {
                        BringUp::Start
                    };
                    let driven = self.cold_boot(claimed, how).await;
                    return self.complete_start(driven).await;
                }
                (VmState::Running | VmState::Paused, None)
                    if self.fail_vmm_lost(&row, now).await?.is_some() =>
                {
                    self.forget_guest(&row.id);
                }
                (VmState::Running, None) => {
                    if let Some(active) = self.store.mark_active(&row, now).await? {
                        return Ok(active);
                    }
                }
                (_, Some(p)) if p.live(now) => {
                    let waking = matches!(p.op, VmOp::Start | VmOp::Reset | VmOp::Wake);
                    if !waking || row.state == VmState::Running {
                        return Err(vm_busy());
                    }
                    return Ok(row);
                }
                (state, Some(_)) => match next(Some(state), Transition::Fail) {
                    Ok(to) => {
                        self.store
                            .transition(&row, to, REASON_TIMEOUT, now, false, None)
                            .await?;
                    }
                    Err(_) if state == VmState::Archived => {
                        self.store.claim(&row, None).await?;
                    }
                    Err(e) => return Err(e.into()),
                },
                (VmState::Failed, None)
                    if !self
                        .driver
                        .has_snapshot(&row.spec())
                        .await
                        .map_err(|e| driver_status(&e))? =>
                {
                    let to = next(Some(row.state), Transition::Reset)?;
                    if let Some(starting) = self.claim_reset(row, to, wants_shared).await? {
                        let rebuilt = self.cold_boot(starting, BringUp::UNSYNCED_RESET).await;
                        return self.complete_start(rebuilt).await;
                    }
                }
                (_, None) => {
                    next(Some(row.state), Transition::Wake)?;
                    if let Some(woke) = self.wake(row, wants_shared).await? {
                        return Ok(woke);
                    }
                }
            }
        }
        Err(conflict())
    }

    async fn create_unless_erasing(
        &self,
        key: &VmKey,
        wants_shared: bool,
        now: i64,
    ) -> Result<Option<VmRow>, Status> {
        if self.store.erasure_running(&key.user_id).await? {
            tracing::warn!("ensure_running: create refused, the user's erasure is running");
            return Err(erasure_running());
        }
        let new = NewVm {
            id: ulid::Ulid::generate().to_string(),
            key: key.clone(),
            image_version: self.image_version.clone(),
            shared_enabled: wants_shared,
            start_until: now + self.claim_timeout,
        };
        Ok(self.store.create(&new, now).await?)
    }

    pub(super) async fn cold_boot(&self, claimed: VmRow, how: BringUp) -> Leased {
        let claimed = self.retarget(claimed).await;
        self.bring_up(claimed, how).await
    }

    async fn wake(&self, mut row: VmRow, wants_shared: bool) -> Result<Option<VmRow>, Status> {
        self.apply_shared(&mut row, wants_shared).await?;
        let now = self.clock.now_secs();
        let Some(claimed) = self
            .store
            .claim(&row, Some(self.claim_until(VmOp::Wake, now)))
            .await?
        else {
            return Ok(None);
        };
        let (claimed, unseen) = self.wake_up(claimed).await?;
        let settle = Settle {
            to: next(Some(claimed.state), Transition::Wake)?,
            reason: Transition::Wake.as_str(),
            active: true,
        };
        let woke = self
            .settle(&claimed, VmOp::Wake, settle, &unseen)
            .await?
            .ok_or_else(conflict)?;
        self.stop_due_programs(&woke).await;
        self.replay_programs(&woke);
        self.deliver_scratch_clears(&woke);
        Ok(Some(woke))
    }

    pub(super) async fn apply_shared(
        &self,
        row: &mut VmRow,
        wants_shared: bool,
    ) -> Result<(), Status> {
        if row.kind != VmKind::Isolated {
            return Ok(());
        }
        for _ in 0..MAX_ATTEMPTS {
            if row.shared_enabled == wants_shared {
                return Ok(());
            }
            let now = self.clock.now_secs();
            if row.pending.is_some_and(|p| p.live(now)) {
                return Err(vm_busy());
            }
            if let Some(updated) = self
                .store
                .set_shared_enabled(row, wants_shared, now)
                .await?
            {
                *row = updated;
                return Ok(());
            }
            *row = self
                .store
                .get_by_id(&row.user_id, &row.id)
                .await?
                .ok_or_else(|| Status::not_found("vm_not_found"))?;
        }
        Err(conflict())
    }

    pub async fn status(&self, key: &VmKey) -> Result<VmRow, Status> {
        self.store
            .get(key)
            .await?
            .ok_or_else(|| Status::not_found("vm_not_found"))
    }

    pub async fn sleep(&self, key: &VmKey) -> Result<VmRow, Status> {
        let row = self.status(key).await?;
        let now = self.clock.now_secs();
        let (t, op) = if row.state == VmState::Paused {
            (Transition::Hibernate, VmOp::Hibernate)
        } else {
            (Transition::Pause, VmOp::Pause)
        };
        next(Some(row.state), t)?;
        match row.pending {
            Some(p) if p.live(now) => Err(vm_busy()),
            Some(p) if p.op != op => {
                let to = next(Some(row.state), Transition::Fail)?;
                let failed = self
                    .store
                    .transition(&row, to, REASON_TIMEOUT, now, false, None)
                    .await?
                    .ok_or_else(conflict)?;
                self.advance(&failed, t).await
            }
            _ => self.advance(&row, t).await,
        }
    }

    pub(super) async fn claim_reset(
        &self,
        mut row: VmRow,
        to: VmState,
        wants_shared: bool,
    ) -> Result<Option<VmRow>, Status> {
        self.apply_shared(&mut row, wants_shared).await?;
        let now = self.clock.now_secs();
        let claim = self.claim_until(VmOp::Reset, now);
        Ok(self
            .store
            .transition(&row, to, Transition::Reset.as_str(), now, true, Some(claim))
            .await?)
    }

    pub async fn advance(&self, row: &VmRow, t: Transition) -> Result<VmRow, Status> {
        self.advance_syncing(row, t, true).await
    }

    pub(super) async fn advance_syncing(
        &self,
        row: &VmRow,
        t: Transition,
        sync: bool,
    ) -> Result<VmRow, Status> {
        let to = next(Some(row.state), t)?;
        let now = self.clock.now_secs();
        let op = match t {
            Transition::Pause => VmOp::Pause,
            Transition::Hibernate => VmOp::Hibernate,
            Transition::Archive | Transition::Retire => VmOp::Archive,
            _ => {
                return self
                    .store
                    .transition(row, to, t.as_str(), now, false, None)
                    .await?
                    .ok_or_else(conflict);
            }
        };
        let Some(claimed) = self
            .store
            .claim(row, Some(self.claim_until(op, now)))
            .await?
        else {
            return Err(conflict());
        };
        self.forget_guest(&claimed.id);
        let spec = claimed.spec();
        let Leased {
            row: claimed,
            unseen,
            done,
        } = match t {
            Transition::Pause => {
                let pause = async {
                    if sync {
                        self.sync_guest(&spec).await;
                    }
                    self.driver.pause(&spec).await
                };
                self.leased(claimed, pause).await
            }
            Transition::Hibernate => self.leased(claimed, self.driver.hibernate(&spec)).await,
            Transition::Retire => {
                let retire = async {
                    self.driver.stop(&spec).await?;
                    self.driver.archive(&spec).await
                };
                self.leased(claimed, retire).await
            }
            _ => self.leased(claimed, self.driver.archive(&spec)).await,
        };
        if let Err(fault) = done {
            let e = match fault {
                Fault::Driver(e) => e,
                Fault::Timeout => return Err(self.abandon(&claimed, op, &unseen).await),
                Fault::LeaseLost => return Err(self.lease_lost(&claimed, op, &unseen).await),
            };
            match self.release(&claimed, &unseen).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    tracing::warn!(vm_id = %row.id, "claim not released: row moved on");
                }
                Err(se) => {
                    tracing::error!(error = %se, vm_id = %row.id, "claim not released");
                }
            }
            return Err(driver_status(&e));
        }
        let settle = Settle {
            to,
            reason: t.as_str(),
            active: false,
        };
        self.settle(&claimed, op, settle, &unseen)
            .await?
            .ok_or_else(conflict)
    }

    pub(super) async fn complete_start(&self, driven: Leased) -> Result<VmRow, Status> {
        let Leased {
            row: starting,
            unseen,
            done,
        } = driven;
        let op = starting.pending.map_or(VmOp::Start, |p| p.op);
        match done {
            Ok(()) => {}
            Err(Fault::Driver(e)) => return Err(self.mark_failed(&starting, &e, &unseen).await),
            Err(Fault::Timeout) => return Err(self.abandon(&starting, op, &unseen).await),
            Err(Fault::LeaseLost) => return Err(self.lease_lost(&starting, op, &unseen).await),
        }
        self.replays.interrupt(&starting.id);
        let settle = Settle {
            to: next(Some(starting.state), Transition::Started)?,
            reason: Transition::Started.as_str(),
            active: true,
        };
        let booted = self
            .settle(&starting, op, settle, &unseen)
            .await?
            .ok_or_else(conflict)?;
        self.forget_programs(&booted).await;
        self.replay_programs(&booted);
        self.deliver_scratch_clears(&booted);
        Ok(booted)
    }
}

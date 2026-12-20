use std::collections::BTreeMap;

use crate::config::KeepAwakeLimits;
use crate::desktop::ProgramLogMark;
use crate::keep_awake::KeepAwakeRow;
use crate::programs::ProgramOwner;
use crate::store::{StoreError, VmRow};

use super::Lifecycle;

fn holds(row: &KeepAwakeRow, now: i64, grace: i64) -> bool {
    now < row.check_at || row.notified_at == 0 || now < row.notified_at + grace
}

fn due(row: &KeepAwakeRow, now: i64) -> bool {
    row.notified_at == 0 && row.check_at <= now
}

const SECS_PER_MINUTE: i64 = 60;

fn renewal(
    row: &KeepAwakeRow,
    mark: Option<ProgramLogMark>,
    limits: &KeepAwakeLimits,
    now: i64,
) -> Option<i64> {
    let (minutes, seen, mark) = (row.minutes?, row.log_mark?, mark?);
    if row.auto_renewals >= limits.auto_renew_max || seen == mark {
        return None;
    }
    let minutes = minutes.clamp(limits.min_minutes, limits.max_minutes);
    if (row.auto_renewals + 1).saturating_mul(minutes) > limits.auto_renew_total_minutes {
        return None;
    }
    Some(now + minutes * SECS_PER_MINUTE)
}

fn owned(rows: &[KeepAwakeRow], vm: &VmRow, owner: &ProgramOwner) -> Vec<KeepAwakeRow> {
    let theirs = rows.iter().filter(|r| r.user_id == vm.user_id);
    let theirs = theirs.filter(|r| r.agent_id == owner.agent_id);
    theirs.cloned().collect()
}

impl Lifecycle {
    pub(super) async fn keep_awake_holds(&self, vm: &VmRow, owner: &ProgramOwner) -> bool {
        let rows = match self.keep_awake.keep_awake_rows(vm).await {
            Ok(rows) => owned(&rows, vm, owner),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "keep-awake times unreadable");
                return true;
            }
        };
        let (now, grace) = (self.clock.now_secs(), self.keep_awake_limits.grace_secs);
        let holding: Vec<_> = rows.iter().filter(|r| holds(r, now, grace)).collect();
        if holding.is_empty() {
            return false;
        }
        match self.running_names(vm, owner).await {
            Ok(names) => holding.iter().any(|r| names.contains(&r.name)),
            Err(()) => true,
        }
    }

    async fn running_names(&self, vm: &VmRow, owner: &ProgramOwner) -> Result<Vec<String>, ()> {
        let spec = vm.spec();
        let names = self.desktops.running_program_names(&spec, &owner.agent_id);
        names.await.map_err(|e| {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %owner.agent_id,
                "running programs unknown; keep-awake held for this scan");
        })
    }

    pub(super) async fn sweep_keep_awake(&self, vm: &VmRow) {
        let rows = match self.keep_awake.keep_awake_rows(vm).await {
            Ok(rows) if !rows.is_empty() => rows,
            Ok(_) => return,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "keep-awake times unreadable");
                return;
            }
        };
        let owners = match self.programs.owners(vm).await {
            Ok(owners) => owners,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "program owners unreadable");
                return;
            }
        };
        let now = self.clock.now_secs();
        for owner in owners.iter().filter(|o| !o.start_in_flight(now)) {
            self.sweep_owner_keep_awake(vm, owner, owned(&rows, vm, owner))
                .await;
        }
    }

    async fn sweep_owner_keep_awake(
        &self,
        vm: &VmRow,
        owner: &ProgramOwner,
        rows: Vec<KeepAwakeRow>,
    ) {
        if rows.is_empty() || !self.may_keep_programs(vm, owner).await {
            return;
        }
        let Ok(names) = self.running_names(vm, owner).await else {
            return;
        };
        let (running, ended): (Vec<_>, Vec<_>) =
            rows.into_iter().partition(|r| names.contains(&r.name));
        for row in &ended {
            self.drop_ended_keep_awake(vm, row).await;
        }
        self.ask_due_checks(vm, owner, running).await;
    }

    async fn ask_due_checks(&self, vm: &VmRow, owner: &ProgramOwner, running: Vec<KeepAwakeRow>) {
        let now = self.clock.now_secs();
        let marks = self.watched_marks(vm, owner, &running, now).await;
        for row in running.iter().filter(|r| r.log_mark.is_none()) {
            if let Some(mark) = marks.get(&row.name) {
                self.store_baseline(vm, row, *mark).await;
            }
        }
        let due: Vec<_> = running.into_iter().filter(|r| due(r, now)).collect();
        if due.is_empty() || self.owner_busy(vm, owner).await {
            return;
        }
        for row in &due {
            let mark = marks.get(&row.name).copied();
            match renewal(row, mark, &self.keep_awake_limits, now).zip(mark) {
                Some((check_at, mark)) if self.auto_renew(vm, row, check_at, mark).await => {}
                _ => self.ask_check(vm, row, now).await,
            }
        }
    }

    async fn watched_marks(
        &self,
        vm: &VmRow,
        owner: &ProgramOwner,
        running: &[KeepAwakeRow],
        now: i64,
    ) -> BTreeMap<String, ProgramLogMark> {
        if self.keep_awake_limits.auto_renew_max <= 0 {
            return BTreeMap::new();
        }
        let watched = running
            .iter()
            .filter(|r| r.notified_at == 0 && r.minutes.is_some());
        let watched = watched.filter(|r| r.log_mark.is_none() || due(r, now));
        let names: Vec<String> = watched.map(|r| r.name.clone()).collect();
        if names.is_empty() {
            return BTreeMap::new();
        }
        let spec = vm.spec();
        let asked = self
            .desktops
            .program_log_marks(&spec, &owner.agent_id, &names);
        asked.await.unwrap_or_else(|e| {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %owner.agent_id,
                "log marks unknown; due keep-awake checks are asked");
            BTreeMap::new()
        })
    }

    async fn store_baseline(&self, vm: &VmRow, row: &KeepAwakeRow, mark: ProgramLogMark) {
        if let Err(e) = self.keep_awake.record_log_mark(row, mark).await {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %row.agent_id,
                "keep-awake log baseline not stored");
        }
    }

    async fn auto_renew(
        &self,
        vm: &VmRow,
        row: &KeepAwakeRow,
        check_at: i64,
        mark: ProgramLogMark,
    ) -> bool {
        match self.keep_awake.auto_renew(row, check_at, mark).await {
            Ok(renewed) => {
                if renewed {
                    tracing::info!(vm_id = %vm.id, agent_id = %row.agent_id, name = %row.name,
                        renewals = row.auto_renewals + 1, "keep-awake renewed: log changed");
                }
                true
            }
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %row.agent_id,
                    "keep-awake not renewed; the check is asked");
                false
            }
        }
    }

    async fn may_keep_programs(&self, vm: &VmRow, owner: &ProgramOwner) -> bool {
        self.stop_due(vm, owner).await.map_or_else(
            |e| {
                tracing::warn!(error = %e, vm_id = %vm.id, "keep-awake checks not judged");
                false
            },
            |due| !due,
        )
    }

    async fn owner_busy(&self, vm: &VmRow, owner: &ProgramOwner) -> bool {
        let unfinished = self
            .programs
            .has_unfinished_task(&vm.user_id, &owner.agent_id);
        unfinished.await.unwrap_or_else(|e: StoreError| {
            tracing::warn!(error = %e, vm_id = %vm.id, "program owner unreadable");
            true
        })
    }

    async fn drop_ended_keep_awake(&self, vm: &VmRow, row: &KeepAwakeRow) {
        let dropped =
            (self.keep_awake).drop_keep_awake(&row.user_id, &row.vm_id, &row.agent_id, &row.name);
        match dropped.await {
            Ok(()) => tracing::info!(table = "program_keep_awake", vm_id = %vm.id,
                agent_id = %row.agent_id, name = %row.name, reason = "program_ended",
                "program record deleted"),
            Err(e) => tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %row.agent_id,
                "keep-awake time of an ended program not dropped"),
        }
    }

    async fn ask_check(&self, vm: &VmRow, row: &KeepAwakeRow, now: i64) {
        match self.keep_awake.mark_check_due(row, now).await {
            Ok(true) => tracing::info!(vm_id = %vm.id, agent_id = %row.agent_id,
                "keep-awake check due; agent asked"),
            Ok(false) => {}
            Err(e) => tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %row.agent_id,
                "keep-awake check not asked; retried next scan"),
        }
    }
}

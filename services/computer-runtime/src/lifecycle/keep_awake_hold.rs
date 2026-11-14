//! The keep-awake hold of the idle loop. A program with a check time keeps its RUNNING VM awake
//! while the daemon reports it running and its check is not yet due, not yet asked, or asked less
//! than the grace time ago. The program sweep asks a due check once, with a
//! `computer.keep_awake_check_due` event, when the program runs and its owner may keep programs
//! here and has no unfinished task; it drops the rows of programs the daemon no longer reports.
//! Only the owner's own rows on the VM count. A read that fails holds the VM for the scan and
//! asks nothing.

use crate::keep_awake::KeepAwakeRow;
use crate::programs::ProgramOwner;
use crate::store::{StoreError, VmRow};

use super::Lifecycle;

/// Whether `row` still holds at `now`: its check is not due, not asked, or asked under `grace`
/// seconds ago.
fn holds(row: &KeepAwakeRow, now: i64, grace: i64) -> bool {
    now < row.check_at || row.notified_at == 0 || now < row.notified_at + grace
}

/// Whether `row` is due to be asked at `now`.
fn due(row: &KeepAwakeRow, now: i64) -> bool {
    row.notified_at == 0 && row.check_at <= now
}

/// `owner`'s rows among `rows` of `vm`.
fn owned(rows: &[KeepAwakeRow], vm: &VmRow, owner: &ProgramOwner) -> Vec<KeepAwakeRow> {
    let theirs = rows.iter().filter(|r| r.user_id == vm.user_id);
    let theirs = theirs.filter(|r| r.agent_id == owner.agent_id);
    theirs.cloned().collect()
}

impl Lifecycle {
    /// Whether one of `owner`'s programs on `vm` holds it awake by its check time. Called only
    /// for an owner that may keep programs here. A failed read of the rows or of the running
    /// programs holds for this scan.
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

    /// The names of `owner`'s running programs on `vm`; `Err` (logged) when the daemon does not
    /// answer.
    async fn running_names(&self, vm: &VmRow, owner: &ProgramOwner) -> Result<Vec<String>, ()> {
        let spec = vm.spec();
        let names = self.desktops.running_program_names(&spec, &owner.agent_id);
        names.await.map_err(|e| {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %owner.agent_id,
                "running programs unknown; keep-awake held for this scan");
        })
    }

    /// The keep-awake part of the program sweep of the RUNNING `vm`: for every owner with rows
    /// here, no start in flight and no stop due, drops the rows of programs that ended and asks
    /// the due checks. A VM with no rows costs one read.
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

    /// Drops `owner`'s `rows` of programs that ended and asks its due checks, when `owner` may
    /// keep programs on `vm` and the daemon answers.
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

    /// Asks the due checks among `owner`'s `running` rows, unless `owner` has an unfinished task.
    async fn ask_due_checks(&self, vm: &VmRow, owner: &ProgramOwner, running: Vec<KeepAwakeRow>) {
        let now = self.clock.now_secs();
        let due: Vec<_> = running.into_iter().filter(|r| due(r, now)).collect();
        if due.is_empty() || self.owner_busy(vm, owner).await {
            return;
        }
        for row in &due {
            self.ask_check(vm, row, now).await;
        }
    }

    /// Whether `owner` may keep programs on `vm`: no stop is due. Unknown counts as no.
    async fn may_keep_programs(&self, vm: &VmRow, owner: &ProgramOwner) -> bool {
        self.stop_due(vm, owner).await.map_or_else(
            |e| {
                tracing::warn!(error = %e, vm_id = %vm.id, "keep-awake checks not judged");
                false
            },
            |due| !due,
        )
    }

    /// Whether `owner` has an unfinished task, which defers its checks. Unknown counts as yes.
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

    /// Asks `row`'s check: marks it asked at `now` and appends the check-due event, once.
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

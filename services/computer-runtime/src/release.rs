//! Releasing a deleted agent's rows on its user's shared VM: its `computer.desktop` row and its
//! `computer.control_lock` row. The desktop row goes only once its guest desktop was stopped on
//! the VM running unclaimed: a paused VM resumes from memory and a hibernated or archived one
//! restores its snapshot, so the desktop would come back holding the display, and no state
//! guarantees a cold boot. Until then the row stays, keeping its display reserved, and the
//! reconcile retries it. The lock row has no guest process and goes at once. Runs when the agent
//! is deleted, and from the orphan reconcile, which finds the rows of agents purged from
//! `registry.agent`: once at startup, then every [`ORPHAN_SCAN_INTERVAL`]. Desktops on isolated
//! VMs are left: they go with their VM's row.

use std::sync::Arc;
use std::time::Duration;

use crate::lifecycle::Lifecycle;
use crate::machine::{VmKind, VmState};
use crate::store::{AgentRef, DesktopRow, VmRow};

/// How long a deleted agent's guest desktop may take to stop; past it the row is kept for the
/// next reconcile.
pub const DESKTOP_STOP_DEADLINE: Duration = Duration::from_secs(10);
/// How often the reconcile looks for rows of agents that no longer exist.
pub const ORPHAN_SCAN_INTERVAL: Duration = Duration::from_hours(1);
/// Most agents read per reconcile page.
const BATCH: i64 = 100;

impl Lifecycle {
    /// Releases `agent_id`'s desktops on shared VMs and its control lock. Best effort and
    /// idempotent: every failure is logged and leaves that row for the next reconcile, and a
    /// second call finds nothing. Returns how many rows were released.
    pub async fn release_agent(&self, user_id: &str, agent_id: &str) -> usize {
        let desktops = match self.store.agent_desktops(user_id, agent_id).await {
            Ok(desktops) => desktops,
            Err(e) => {
                tracing::warn!(error = %e, user_id, agent_id, "deleted agent's desktops not read");
                Vec::new()
            }
        };
        let mut released = 0;
        for desktop in &desktops {
            released += usize::from(self.release_desktop(desktop).await);
        }
        released + usize::from(self.release_lock(user_id, agent_id).await)
    }

    /// Stops `desktop` in its guest while its shared VM runs unclaimed, then deletes its row.
    /// The row is kept when the VM is in any other state or the stop fails.
    async fn release_desktop(&self, desktop: &DesktopRow) -> bool {
        let Some(vm) = self.shared_vm_of(desktop).await else {
            return false;
        };
        let claimed = vm.pending.is_some_and(|p| p.live(self.clock.now_secs()));
        let stopped = vm.state == VmState::Running
            && !claimed
            && self.stop_guest_desktop(&vm, &desktop.agent_id).await;
        if !stopped {
            tracing::debug!(user_id = %desktop.user_id, agent_id = %desktop.agent_id,
                vm_id = %desktop.vm_id, display = desktop.display,
                "deleted agent's desktop kept until its guest desktop stops");
            return false;
        }
        self.delete_desktop_row(desktop).await
    }

    /// `desktop`'s VM when it is a shared one; `None` otherwise or when it cannot be read.
    async fn shared_vm_of(&self, desktop: &DesktopRow) -> Option<VmRow> {
        match self.store.get_by_id(&desktop.user_id, &desktop.vm_id).await {
            Ok(Some(vm)) if vm.kind == VmKind::Shared => Some(vm),
            Ok(_) => None,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %desktop.vm_id, "desktop's vm not read");
                None
            }
        }
    }

    /// Deletes `desktop`'s row; `false` when it was already gone or the delete failed.
    async fn delete_desktop_row(&self, desktop: &DesktopRow) -> bool {
        match self.store.delete_desktop(desktop).await {
            Ok(released) => {
                if released {
                    tracing::info!(user_id = %desktop.user_id, agent_id = %desktop.agent_id,
                        vm_id = %desktop.vm_id, display = desktop.display,
                        "deleted agent's desktop released");
                }
                released
            }
            Err(e) => {
                let vm_id = &desktop.vm_id;
                tracing::warn!(error = %e, %vm_id, "deleted agent's desktop not released");
                false
            }
        }
    }

    /// Stops `agent_id`'s desktop in `vm`'s guest within [`DESKTOP_STOP_DEADLINE`]; whether it
    /// stopped (the daemon's stop is idempotent: a desktop not running counts as stopped). A
    /// failure is logged.
    async fn stop_guest_desktop(&self, vm: &VmRow, agent_id: &str) -> bool {
        let spec = vm.spec();
        let stop = self.desktops.stop(&spec, agent_id);
        match tokio::time::timeout(DESKTOP_STOP_DEADLINE, stop).await {
            Ok(Ok(())) => true,
            Ok(Err(e)) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "guest desktop not stopped");
                false
            }
            Err(_) => {
                tracing::warn!(vm_id = %vm.id, agent_id, "guest desktop stop timed out");
                false
            }
        }
    }

    /// Deletes `agent_id`'s control lock row; `false` when there was none or the delete failed.
    async fn release_lock(&self, user_id: &str, agent_id: &str) -> bool {
        match self.store.delete_control_lock(user_id, agent_id).await {
            Ok(released) => {
                if released {
                    tracing::info!(user_id, agent_id, "deleted agent's control lock released");
                }
                released
            }
            Err(e) => {
                tracing::warn!(error = %e, user_id, agent_id, "control lock not released");
                false
            }
        }
    }

    /// One reconcile: releases the rows of every agent with a desktop or control lock that
    /// [`crate::store::AgentRows::agent_exists`] says is gone (purged; an archived agent stays).
    /// An agent whose check fails is skipped. Returns how many rows were released.
    pub async fn reconcile_orphans(&self) -> usize {
        let released = self.reconcile_desktops().await;
        released + self.reconcile_folders().await
    }

    /// The second pass of [`Self::release_agent_folder`]: an agent purged from `registry.agent`
    /// whose shared folder still has rows (a `files@1` call or a sync that landed after the
    /// delete) is released again. Returns how many files were released.
    async fn reconcile_folders(&self) -> usize {
        let mut after: Option<AgentRef> = None;
        let mut released = 0;
        loop {
            let page = match self.store.agents_with_folders(after.as_ref(), BATCH).await {
                Ok(page) => page,
                Err(e) => {
                    tracing::error!(error = %e, "orphan folder scan failed");
                    return released;
                }
            };
            for agent in &page {
                released += self.release_folder_if_gone(agent).await;
            }
            if page.len() < usize::try_from(BATCH).unwrap_or(usize::MAX) {
                return released;
            }
            after = page.last().cloned();
        }
    }

    /// Releases `agent`'s folder when it no longer exists; 0 when it does or a step failed.
    async fn release_folder_if_gone(&self, agent: &AgentRef) -> usize {
        let (user_id, agent_id) = (agent.user_id.as_str(), agent.agent_id.as_str());
        match self.store.agent_exists(user_id, agent_id).await {
            Ok(false) => match self.release_agent_folder(user_id, agent_id).await {
                Ok(done) => done.files,
                Err(_) => 0, // already logged, with counts only
            },
            Ok(true) => 0,
            Err(e) => {
                tracing::warn!(error = %e, "agent existence not checked");
                0
            }
        }
    }

    /// The desktop and control-lock rows of purged agents.
    async fn reconcile_desktops(&self) -> usize {
        let mut after: Option<AgentRef> = None;
        let mut released = 0;
        loop {
            let page = match self.store.agents_with_rows(after.as_ref(), BATCH).await {
                Ok(page) => page,
                Err(e) => {
                    tracing::error!(error = %e, "orphan scan failed");
                    return released;
                }
            };
            for agent in &page {
                released += self.release_if_gone(agent).await;
            }
            if page.len() < usize::try_from(BATCH).unwrap_or(usize::MAX) {
                return released;
            }
            after = page.last().cloned();
        }
    }

    /// Releases `agent`'s rows when it no longer exists; 0 when it does or the check failed.
    async fn release_if_gone(&self, agent: &AgentRef) -> usize {
        let (user_id, agent_id) = (agent.user_id.as_str(), agent.agent_id.as_str());
        match self.store.agent_exists(user_id, agent_id).await {
            Ok(true) => 0,
            Ok(false) => self.release_agent(user_id, agent_id).await,
            Err(e) => {
                tracing::warn!(error = %e, user_id, agent_id, "agent existence not checked");
                0
            }
        }
    }
}

/// Runs [`Lifecycle::reconcile_orphans`] at once, then every `interval`, until the task is
/// dropped.
pub async fn run_orphan_loop(lifecycle: Arc<Lifecycle>, interval: Duration) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        // The first tick completes at once: the startup reconcile.
        ticker.tick().await;
        let released = lifecycle.reconcile_orphans().await;
        if released > 0 {
            tracing::info!(released, "released rows of deleted agents");
        }
    }
}

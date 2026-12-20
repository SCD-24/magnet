use std::sync::Arc;
use std::time::Duration;

use crate::lifecycle::Lifecycle;
use crate::machine::{VmKind, VmState};
use crate::store::{AgentRef, DesktopRow, RoomRef, VmRow};

pub const DESKTOP_STOP_DEADLINE: Duration = Duration::from_secs(10);
pub const ORPHAN_SCAN_INTERVAL: Duration = Duration::from_hours(1);
const BATCH: i64 = 100;

impl Lifecycle {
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

    pub async fn reconcile_orphans(&self) -> usize {
        let released = self.reconcile_desktops().await;
        released + self.reconcile_folders().await + self.reconcile_room_folders().await
    }

    pub async fn reconcile_expired_tmp(&self, ttl_secs: i64) -> usize {
        if ttl_secs <= 0 {
            return 0;
        }
        let cutoff = self.clock.now_secs().saturating_sub(ttl_secs);
        let mut after: Option<String> = None;
        let mut expired = 0;
        loop {
            let page = match self
                .store
                .users_with_expired_tmp(cutoff, after.as_deref(), BATCH)
                .await
            {
                Ok(page) => page,
                Err(e) => {
                    tracing::error!(error = %e, "expired tmp scan failed");
                    return expired;
                }
            };
            for user_id in &page {
                if let Ok(done) = self.expire_user_tmp(user_id, cutoff).await {
                    expired += done.files;
                }
            }
            if page.len() < usize::try_from(BATCH).unwrap_or(usize::MAX) {
                return expired;
            }
            after = page.last().cloned();
        }
    }

    async fn reconcile_room_folders(&self) -> usize {
        let mut after: Option<RoomRef> = None;
        let mut released = 0;
        loop {
            let page = match self.store.rooms_with_folders(after.as_ref(), BATCH).await {
                Ok(page) => page,
                Err(e) => {
                    tracing::error!(error = %e, "orphan room folder scan failed");
                    return released;
                }
            };
            for room in &page {
                released += self.release_room_folder_if_gone(room).await;
            }
            if page.len() < usize::try_from(BATCH).unwrap_or(usize::MAX) {
                return released;
            }
            after = page.last().cloned();
        }
    }

    async fn release_room_folder_if_gone(&self, room: &RoomRef) -> usize {
        let (user_id, room_id) = (room.user_id.as_str(), room.room_id.as_str());
        match self.store.room_exists(user_id, room_id).await {
            Ok(false) => match self.release_room_folder(user_id, room_id).await {
                Ok(done) => done.files,
                Err(_) => 0,
            },
            Ok(true) => 0,
            Err(e) => {
                tracing::warn!(error = %e, "room existence not checked");
                0
            }
        }
    }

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

    async fn release_folder_if_gone(&self, agent: &AgentRef) -> usize {
        let (user_id, agent_id) = (agent.user_id.as_str(), agent.agent_id.as_str());
        match self.store.agent_exists(user_id, agent_id).await {
            Ok(false) => match self.release_agent_folder(user_id, agent_id).await {
                Ok(done) => done.files,
                Err(_) => 0,
            },
            Ok(true) => 0,
            Err(e) => {
                tracing::warn!(error = %e, "agent existence not checked");
                0
            }
        }
    }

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

pub async fn run_orphan_loop(lifecycle: Arc<Lifecycle>, interval: Duration, tmp_ttl_secs: i64) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        let released = lifecycle.reconcile_orphans().await;
        if released > 0 {
            tracing::info!(released, "released rows of deleted agents and rooms");
        }
        let expired = lifecycle.reconcile_expired_tmp(tmp_ttl_secs).await;
        if expired > 0 {
            tracing::info!(expired, "expired shared tmp files");
        }
    }
}

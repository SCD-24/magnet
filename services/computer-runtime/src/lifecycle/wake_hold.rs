//! What holds a due wake back, for the user's own list of pending wakes.
//!
//! The wake sweep (`wake_sweep`) defers a due wake while its agent has a queued or running task and
//! only logs it. The listing asks the same question ([`ProgramStore::wake_holding_task`], the same
//! tenant-scoped answer) so the user sees why a wake that is past its deadline has not fired,
//! instead of a wake that merely looks late, and flags a hold that lasted the maximum hold age
//! ([`WakeLimits::max_hold_secs`]) as stale. Read only: nothing is fired, dropped or changed, and
//! a holding task that cannot be read leaves the wake without a hold (it reads as plainly due).

use std::collections::BTreeMap;

use tonic::Status;

use crate::config::WakeLimits;
use crate::programs::HoldingTask;
use crate::wake::{HeldWake, WakeHold, WakeRow};

use super::Lifecycle;

/// The hold `task` puts on the due `wake` at `now`; stale once it lasted `limits.max_hold_secs`.
fn hold_of(wake: &WakeRow, task: &HoldingTask, now: i64, limits: &WakeLimits) -> WakeHold {
    let held_secs = now.saturating_sub(wake.due_since()).max(0);
    WakeHold {
        task_id: task.task_id.clone(),
        task_status: task.status.clone(),
        task_since: task.created_at(),
        held_secs,
        stale: held_secs >= limits.max_hold_secs,
    }
}

impl Lifecycle {
    /// `ListWakes`: [`Self::list_wakes`], each due wake with the task that holds it, if one does.
    /// The holding task is asked once per agent that has a due wake, under `user_id` only.
    pub async fn list_wakes_held(
        &self,
        user_id: &str,
        agent_id: Option<&str>,
    ) -> Result<Vec<HeldWake>, Status> {
        let rows = self.list_wakes(user_id, agent_id).await?;
        let now = self.clock.now_secs();
        let mut tasks: BTreeMap<String, Option<HoldingTask>> = BTreeMap::new();
        for row in rows.iter().filter(|r| r.due_reason(now).is_some()) {
            if tasks.contains_key(&row.agent_id) {
                continue;
            }
            let asked = self
                .programs
                .wake_holding_task(user_id, &row.agent_id)
                .await;
            let task = asked.unwrap_or_else(|e| {
                tracing::warn!(error = %e, user_id, agent_id = %row.agent_id,
                    "wake holding task unreadable; wakes listed without a hold");
                None
            });
            tasks.insert(row.agent_id.clone(), task);
        }
        let held = rows.into_iter().map(|wake| {
            let task = tasks.get(&wake.agent_id).and_then(Option::as_ref);
            let due = wake.due_reason(now).is_some();
            let hold = task
                .filter(|_| due)
                .map(|task| hold_of(&wake, task, now, &self.wake_limits));
            HeldWake { wake, hold }
        });
        Ok(held.collect())
    }
}

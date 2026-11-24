//! Gathering what a spawn's hard rules are checked against ([`spawn::check_spawn`]).

use guard_proto::guard::v1::Grant as PbGrant;
use serde_json::Value;
use tonic::Status;

use super::convert::store_err;
use super::decide::grant_for_tool;
use super::propose::Call;
use crate::eval::spawn::{self, Ceiling, Limits, SpawnFacts};
use crate::eval::{Decision, GrantMode};

/// The store's and the sub-agent row's part of a spawn's facts.
pub(super) struct SpawnInputs {
    in_room: bool,
    parent_depth: i32,
    running: i32,
    total: i32,
    limits: Limits,
    ceiling: Option<Ceiling>,
}

impl SpawnInputs {
    /// The hard rules of the spawn `args` proposed by an agent holding `grants`; `Some` is a BLOCK.
    pub(super) fn check(
        &self,
        args: &Value,
        grants: &[PbGrant],
        agent_id: &str,
    ) -> Option<Decision> {
        let holds = |tool: &str, action: &str| {
            let grant = grant_for_tool(grants, tool);
            super::legacy_grant::note(grant.as_ref(), agent_id, tool);
            grant.is_some_and(|g| g.mode != GrantMode::Deny && g.covers_action(action))
        };
        let facts = SpawnFacts {
            in_room: self.in_room,
            parent_depth: self.parent_depth,
            running: self.running,
            total: self.total,
            limits: self.limits,
            holds: &holds,
            parent_ceiling: self.ceiling.as_ref(),
        };
        spawn::check_spawn(args, &facts)
    }
}

impl Call<'_> {
    /// Room work, depth and root, the two counts under the root, the limits and the ceiling.
    pub(super) async fn spawn_inputs(&self) -> Result<SpawnInputs, Status> {
        // The room of the task itself, not of its chain: a room task need not be in a chain.
        // A task delegated out of a room (its parent task is a room task) is room work too.
        let store = &self.d.store;
        let found = store.room_delegation(&self.tp.user_id, &self.req.task_id);
        let found = found.await.map_err(|e| store_err(&e))?;
        let (parent_depth, root) = self.sub.as_ref().map_or_else(
            || (0, self.req.task_id.clone()),
            |s| (s.depth, s.root_task_id.clone()),
        );
        let running = store.running_sub_agent_count(&self.tp.user_id, &root);
        let running = running.await.map_err(|e| store_err(&e))?;
        let total = store.total_sub_agent_count(&self.tp.user_id, &root);
        let total = total.await.map_err(|e| store_err(&e))?;
        Ok(SpawnInputs {
            in_room: found.room.is_some() || found.parent_in_room,
            parent_depth,
            running,
            total,
            limits: self.spawn_limits(),
            ceiling: self.sub_ceiling(),
        })
    }

    /// The proposing task's own ceiling when it is a sub-agent's.
    fn sub_ceiling(&self) -> Option<Ceiling> {
        let sub = self.sub.as_ref()?;
        Some(Ceiling::from_json(&sub.tools_ceiling, &sub.skills))
    }

    fn spawn_limits(&self) -> Limits {
        Limits {
            max_depth: self.d.sub_agent_max_depth,
            max_concurrent: self.d.sub_agent_max_concurrent,
            max_total: self.d.sub_agent_max_total,
        }
    }
}

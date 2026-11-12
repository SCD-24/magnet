//! Room delegation: in a room the current lead may delegate to any other current member, without
//! the lead's agent-wide `can_delegate_to`; the delegate cannot delegate again. Pure: the guard
//! resolves every fact from its own database before calling in.

use super::{evaluate_delegate, Decision, EvalCtx, Recipient, STAGE_HARD};
use crate::config::MAX_ROOM_DELEGATION_DEPTH;

/// Reason of a room delegation proposed by an agent that is not the room's current lead.
pub const REASON_ROOM_DELEGATE_NOT_LEAD: &str = "room_delegate_not_lead";
/// Reason of a room delegation to an agent that is not another current member of the room.
pub const REASON_ROOM_DELEGATE_NOT_MEMBER: &str = "room_delegate_not_member";
/// Reason of a delegation by a task that was itself delegated out of a room.
pub const REASON_ROOM_DELEGATION_DEPTH_EXCEEDED: &str = "room_delegation_depth_exceeded";

/// Room depth of a task delegated out of a room: one step below the room task that delegated it.
const DELEGATED_FROM_ROOM_DEPTH: i32 = 1;

/// The room a delegating task runs in, as the guard resolved it from the database.
#[derive(Debug, Clone, Copy)]
pub struct DelegationRoom<'a> {
    /// The room's current lead, if it has one.
    pub lead: Option<&'a str>,
    /// Agent ids of the room's current members.
    pub members: &'a [String],
}

/// Where a delegating task sits relative to rooms.
#[derive(Debug, Clone, Copy)]
pub struct RoomDelegationFacts<'a> {
    /// The room the task runs in; `None` when it is not a room task.
    pub room: Option<DelegationRoom<'a>>,
    /// True when the task's parent task is a room task (the task was delegated out of a room).
    pub parent_in_room: bool,
}

/// The room rule of a delegation: `Err` is a terminal block; `Ok(Some(members))` replaces the
/// sender's `can_delegate_to` with the room's members; `Ok(None)` leaves the delegation as 1:1.
fn room_targets<'a>(
    sender: &str,
    recipient: &Recipient<'_>,
    facts: &RoomDelegationFacts<'a>,
) -> Result<Option<&'a [String]>, Decision> {
    let Some(room) = facts.room else {
        let too_deep = facts.parent_in_room
            && DELEGATED_FROM_ROOM_DEPTH.saturating_add(1) > MAX_ROOM_DELEGATION_DEPTH;
        if too_deep {
            return Err(Decision::block(
                STAGE_HARD,
                REASON_ROOM_DELEGATION_DEPTH_EXCEEDED,
            ));
        }
        return Ok(None);
    };
    if room.lead != Some(sender) {
        return Err(Decision::block(STAGE_HARD, REASON_ROOM_DELEGATE_NOT_LEAD));
    }
    let member = matches!(recipient, Recipient::Owned(to)
        if *to != sender && room.members.iter().any(|m| m == to));
    if !member {
        return Err(Decision::block(STAGE_HARD, REASON_ROOM_DELEGATE_NOT_MEMBER));
    }
    Ok(Some(room.members))
}

/// Evaluates a delegation under the room rule, then as [`evaluate_delegate`]: a room task's lead
/// delegating to another member is checked against the room's members instead of
/// `can_delegate_to`; every other stage (depth, rules, mode, taint) runs unchanged.
#[must_use]
pub fn evaluate_room_delegate(
    ctx: &EvalCtx<'_>,
    recipient: &Recipient<'_>,
    can_delegate_to: &[String],
    delegation_depth: i32,
    facts: &RoomDelegationFacts<'_>,
) -> Decision {
    match room_targets(ctx.agent_id, recipient, facts) {
        Err(d) => d,
        Ok(Some(members)) => evaluate_delegate(ctx, recipient, members, delegation_depth),
        Ok(None) => evaluate_delegate(ctx, recipient, can_delegate_to, delegation_depth),
    }
}

#[cfg(test)]
#[path = "room_delegate_tests.rs"]
mod tests;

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

/// The room rule, the one source of truth for [`room_targets`] and [`may_delegate_to`]: `Err` is
/// the reason of a terminal block; `Ok(Some(members))` means the room's members replace the
/// sender's `can_delegate_to` (the target is then another current member); `Ok(None)` leaves the
/// delegation as 1:1. `target` is `None` when the recipient is not one of the user's agents.
fn room_rule<'a>(
    sender: &str,
    target: Option<&str>,
    facts: &RoomDelegationFacts<'a>,
) -> Result<Option<&'a [String]>, &'static str> {
    let Some(room) = facts.room else {
        let too_deep = facts.parent_in_room
            && DELEGATED_FROM_ROOM_DEPTH.saturating_add(1) > MAX_ROOM_DELEGATION_DEPTH;
        if too_deep {
            return Err(REASON_ROOM_DELEGATION_DEPTH_EXCEEDED);
        }
        return Ok(None);
    };
    if room.lead != Some(sender) {
        return Err(REASON_ROOM_DELEGATE_NOT_LEAD);
    }
    let member = target.is_some_and(|to| to != sender && room.members.iter().any(|m| m == to));
    if !member {
        return Err(REASON_ROOM_DELEGATE_NOT_MEMBER);
    }
    Ok(Some(room.members))
}

/// The room rule of a delegation: `Err` is a terminal block; `Ok(Some(members))` replaces the
/// sender's `can_delegate_to` with the room's members; `Ok(None)` leaves the delegation as 1:1.
fn room_targets<'a>(
    sender: &str,
    recipient: &Recipient<'_>,
    facts: &RoomDelegationFacts<'a>,
) -> Result<Option<&'a [String]>, Decision> {
    let target = match recipient {
        Recipient::Owned(to) => Some(*to),
        Recipient::NotOwned(_) | Recipient::Invalid => None,
    };
    room_rule(sender, target, facts).map_err(|reason| Decision::block(STAGE_HARD, reason))
}

/// Whether `sender`, in a task with room facts `facts`, may delegate to `target`: in a room only
/// the current lead may, to another current member; outside a room `target` must be in the
/// sender's `can_delegate_to`, except that a task delegated out of a room may not delegate at all.
/// Never to itself. Pure and shared with [`evaluate_room_delegate`]'s room rule; it does not check
/// the delegation depth or that `target` exists, so its answer depends only on these inputs.
#[must_use]
pub fn may_delegate_to(
    sender: &str,
    target: &str,
    can_delegate_to: &[String],
    facts: &RoomDelegationFacts<'_>,
) -> bool {
    match room_rule(sender, Some(target), facts) {
        Err(_) => false,
        Ok(Some(_)) => true,
        Ok(None) => target != sender && can_delegate_to.iter().any(|t| t == target),
    }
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

use super::{evaluate_delegate, Decision, EvalCtx, Recipient, STAGE_HARD};
use crate::config::MAX_ROOM_DELEGATION_DEPTH;

pub const REASON_ROOM_DELEGATE_NOT_LEAD: &str = "room_delegate_not_lead";
pub const REASON_ROOM_DELEGATE_NOT_MEMBER: &str = "room_delegate_not_member";
pub const REASON_ROOM_DELEGATION_DEPTH_EXCEEDED: &str = "room_delegation_depth_exceeded";

const DELEGATED_FROM_ROOM_DEPTH: i32 = 1;

#[derive(Debug, Clone, Copy)]
pub struct DelegationRoom<'a> {
    pub lead: Option<&'a str>,
    pub members: &'a [String],
}

#[derive(Debug, Clone, Copy)]
pub struct RoomDelegationFacts<'a> {
    pub room: Option<DelegationRoom<'a>>,
    pub parent_in_room: bool,
}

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

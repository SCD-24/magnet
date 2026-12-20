use super::{Decision, Outcome, Recipient, STAGE_TAINT};

pub const REASON_ROOM_CHAIN_APPROVED: &str = "room_chain_approved";

#[derive(Debug, Clone, Copy)]
pub struct TaskRoom<'a> {
    pub user_id: &'a str,
    pub room_id: &'a str,
    pub chain_id: &'a str,
    pub members: &'a [String],
}

#[derive(Debug, Clone, Copy)]
pub struct ChainScope<'a> {
    pub user_id: &'a str,
    pub room_id: &'a str,
    pub chain_id: &'a str,
    pub expired: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct RoomChainFacts<'a> {
    pub task: TaskRoom<'a>,
    pub scope: Option<ChainScope<'a>>,
}

#[must_use]
pub fn covers(facts: &RoomChainFacts<'_>, recipient: &Recipient<'_>) -> bool {
    let Recipient::Owned(to) = recipient else {
        return false;
    };
    let (task, Some(scope)) = (facts.task, facts.scope) else {
        return false;
    };
    !scope.expired
        && scope.user_id == task.user_id
        && scope.room_id == task.room_id
        && scope.chain_id == task.chain_id
        && task.members.iter().any(|m| m == to)
}

#[must_use]
pub fn lift_taint(
    d: Decision,
    facts: Option<&RoomChainFacts<'_>>,
    recipient: &Recipient<'_>,
) -> Decision {
    let taint_ask = d.outcome == Outcome::Ask && d.stage == STAGE_TAINT;
    match facts {
        Some(f) if taint_ask && covers(f, recipient) => {
            Decision::allow(STAGE_TAINT, REASON_ROOM_CHAIN_APPROVED)
        }
        _ => d,
    }
}

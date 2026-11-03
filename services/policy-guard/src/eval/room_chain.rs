//! Room-chain approvals: one approval per room conversation lifts the taint ASK on its agent
//! messages. Pure: the guard resolves every fact from its own database before calling in.

use super::{Decision, Outcome, Recipient, STAGE_TAINT};

/// Reason of a tainted agent message allowed by a live room-chain scope.
pub const REASON_ROOM_CHAIN_APPROVED: &str = "room_chain_approved";

/// Where the proposing task sits, as the guard resolved it from the database.
#[derive(Debug, Clone, Copy)]
pub struct TaskRoom<'a> {
    /// Owning user of the task.
    pub user_id: &'a str,
    /// The room (thread) the task runs in.
    pub room_id: &'a str,
    /// The task's conversation chain (`runtime.task.correlation_id`).
    pub chain_id: &'a str,
    /// Agent ids of the room's members.
    pub members: &'a [String],
}

/// A stored room-chain approval scope.
#[derive(Debug, Clone, Copy)]
pub struct ChainScope<'a> {
    /// User who approved.
    pub user_id: &'a str,
    /// Room the approval covers.
    pub room_id: &'a str,
    /// Chain the approval covers.
    pub chain_id: &'a str,
    /// True when the scope's expiry has passed.
    pub expired: bool,
}

/// The room-chain facts of one agent message: the task's place and the scope found for it.
#[derive(Debug, Clone, Copy)]
pub struct RoomChainFacts<'a> {
    /// The proposing task's room and chain.
    pub task: TaskRoom<'a>,
    /// The scope stored for that room and chain, if any.
    pub scope: Option<ChainScope<'a>>,
}

/// Whether `facts` hold a live scope of the task's own user, room and chain, and the recipient
/// is a member of that room.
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

/// Lifts a taint ASK to ALLOW when a room-chain scope covers the message; every other decision
/// (a block, a deny, a rule ASK) is returned unchanged.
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

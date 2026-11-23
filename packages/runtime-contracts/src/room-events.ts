/** Payload of room.wake_capped: members a room message addressed but did not wake (over the cap). */
export interface RoomWakeCappedPayload {
  roomId: string;
  /** The message.received event that addressed the members. */
  eventId: string;
  /** Max members woken per message. */
  limit: number;
  /** Agent ids that were not woken. */
  droppedAgentIds: string[];
}

/** Payload of room.mention_ignored: a mention of something that is not a member of the room. */
export interface RoomMentionIgnoredPayload {
  roomId: string;
  /** The message.received event that carried the mention. */
  eventId: string;
  /** The mentioned handle, when the mention was by handle. */
  handle?: string;
  /** The mentioned agent, when it resolved to one (not a member). */
  agentId?: string;
}

/** Payload of room.no_target: a room message that woke nobody (no mention, no lead, no members). */
export interface RoomNoTargetPayload {
  roomId: string;
  /** The message.received event that woke nobody. */
  eventId: string;
}

/** Payload of room.lead_changed: a room's lead passed to another member when its lead left. */
export interface RoomLeadChangedPayload {
  roomId: string;
  /** The new lead: the earliest-joined remaining member. */
  leadAgentId: string | null;
  /** The lead that left. */
  previousLeadAgentId: string;
  /** Why the lead left: removed from the room, or the agent was permanently deleted. */
  reason: 'member_removed' | 'agent_deleted';
}

/** Payload of agent_wake.event_abandoned: an event a subscriber gave up waking an agent for (text-free). */
export interface WakeAbandonedPayload {
  /** The wake subscriber that abandoned the event. */
  subscriber: string;
  /** Machine-readable reason code for the abandonment. */
  code: string;
  /** The event that was abandoned. */
  eventId: string;
  /** Wake attempts made before giving up. */
  attempts: number;
  /** Age of the event in milliseconds when it was abandoned. */
  ageMs: number;
  /** Thread of the abandoned message.received event; set for a missing active version, so it can be shown there. */
  threadId?: string;
  /** The agent that could not be woken (a missing active version); also stored as the event's agent_id. */
  agentId?: string;
}

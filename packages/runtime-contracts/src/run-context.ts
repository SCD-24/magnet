/** Conversation context returned by buildContext. */
export interface RunContext {
  turns: RunContextTurn[];
  memoryItems: { kind: string; content: string; scope: string }[];
  /** The agent running this turn; optional so in-flight workflows replay. */
  self?: { handle: string; title: string };
  /** The user's other agents (by handle, max 20); unset if unreadable. Optional for replay. */
  teammates?: { handle: string; title: string; description: string }[];
  /**
   * Room turns only: the room's members in join order, this agent and the lead marked. Unset
   * outside rooms. Separate from `teammates`, which is the user's wider team. Optional for replay.
   */
  roomMembers?: RoomMemberContext[];
  /**
   * True when this deployment cannot run agent computers (no real VM driver yet), so the agent must
   * not claim or promise VM access. Unset otherwise; optional so in-flight workflows replay.
   */
  computerUnavailable?: boolean;
  /** True when this turn offers send_agent_message; else the agent must not claim it. Optional for replay. */
  messaging?: boolean;
}

/** One turn of a run's conversation context. */
export interface RunContextTurn {
  role: string;
  text: string;
  createdAt: string;
  /** Room transcripts: the agent that wrote an agent turn, when known. */
  authorAgentId?: string;
  /** Room transcripts: that agent's handle (no @), when known. */
  authorHandle?: string;
}

/** One member of the room a turn runs in. */
export interface RoomMemberContext {
  handle: string;
  title: string;
  description: string;
  self?: boolean;
  lead?: boolean;
}

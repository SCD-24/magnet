import type { OriginEntry } from './provenance.js';
import type { WorkItemState } from './work-item-events.js';

/**
 * One work item another agent changed, as the next turn of a party to it is told (#1428). Ids,
 * enums, a revision, a time and the actor's handle only: never an item's title, ref or fact.
 */
export interface WorkItemChange {
  itemId: string;
  /** The revision after the newest change in the window. */
  rev: number;
  /** The state before the oldest change in the window, and the state after the newest. */
  from: WorkItemState;
  to: WorkItemState;
  /** The agent that made the newest change, and its handle (no @) when the registry gave a plain one. */
  actorId: string;
  actorHandle?: string;
  /** ISO time of the newest change. */
  at: string;
  /** True when a change in the window set or cleared the item's ref. */
  refChanged?: boolean;
  /** True when a change in the window handed the item to another owner. */
  handedOff?: boolean;
}

/** Conversation context returned by buildContext. */
export interface RunContext {
  turns: RunContextTurn[];
  memoryItems: { kind: string; content: string; scope: string }[];
  /** The user's standing goal for this thread; unset when none. Optional for replay. */
  threadGoal?: string;
  /** The agent running this turn; optional so in-flight workflows replay. */
  self?: { handle: string; title: string };
  /**
   * The user's other agents (by handle, max 20); unset if unreadable. Optional for replay.
   * `id` is the agent id the prompt offers for a `magnet://agent/<id>` link; unset in old contexts.
   */
  teammates?: { id?: string; handle: string; title: string; description: string }[];
  /**
   * Room turns only: the room's members in join order, this agent and the lead marked. Unset
   * outside rooms. Separate from `teammates`, which is the user's wider team. Optional for replay.
   */
  roomMembers?: RoomMemberContext[];
  /**
   * Solo turns only: the rooms this agent is a member of, not archived, by id and title. Set only
   * when the rooms tool is offered this turn; unset when the lookup failed. Optional for replay.
   */
  rooms?: { id: string; title: string }[];
  /** Set with `rooms` when the agent is in more rooms than the list holds; the list is then partial. */
  roomsPartial?: boolean;
  /**
   * True when this deployment cannot run agent computers (no real VM driver yet), so the agent must
   * not claim or promise VM access. Unset otherwise; optional so in-flight workflows replay.
   */
  computerUnavailable?: boolean;
  /**
   * True when this turn offers a computer tool (computer@*) after filtering, so the agent is told
   * how to use its VM. Unset otherwise; optional so in-flight workflows replay.
   */
  computerGuidance?: boolean;
  /**
   * True when the agent is set up for web search and this deployment supports it, but the user has
   * not stored a web-search key, so web_search is not offered. The agent then answers a search
   * request with a one-line pointer to Settings. Unset otherwise; optional so in-flight workflows replay.
   */
  webSearchNeedsKey?: boolean;
  /**
   * True when the agent is set up for web search and this deployment supports it, but the key
   * check could not run, so web_search is not offered. The agent then says it cannot search right
   * now. Unset otherwise; optional so in-flight workflows replay.
   */
  webSearchUnavailable?: boolean;
  /** True when this turn offers send_agent_message; else the agent must not claim it. Optional for replay. */
  messaging?: boolean;
  /**
   * Set when this turn offers delegate_task: the handles of the teammates the agent may delegate
   * to. Unset otherwise; optional so in-flight workflows replay.
   */
  delegation?: { handles: string[] };
  /**
   * Where the agent's computer runs, read at task start; present only with computerGuidance.
   * 'unknown' when the lookup failed. Optional so in-flight workflows replay.
   */
  computer?: { isolated: boolean; sharedEnabled: boolean; rootEnabled?: boolean } | 'unknown';
  /** True for a task with no user present (routine, proactive or scheduled run). Optional for replay. */
  unattended?: boolean;
  /** The user's effective system guidance (defaults merged with their overrides). Optional for replay. */
  guidance?: { key: string; text: string }[];
  /**
   * The skills the agent may use this task (built-ins and the user's custom skills, minus the ones
   * switched off for the agent), capped at 100. Set only when a skills tool is granted; unset when
   * the list could not be read. Optional for replay.
   */
  skills?: {
    key: string;
    name: string;
    description: string;
    /**
     * The skill's full text; present only for a sub-agent spawned with preload_skills and only
     * while the total stays within PRELOAD_SKILLS_MAX_CHARS.
     */
    instructions?: string;
  }[];
  /**
   * The skills chosen for this task out of the ones `skills` leaves out; set only when the agent
   * has more custom skills than the list holds. Optional for replay.
   */
  relevantSkills?: { key: string; name: string; description: string }[];
  /** How many usable custom skills are not in `skills`. Optional for replay. */
  skillsMore?: number;
  /**
   * The agent's pinned documents, loaded whole; `tainted` marks an untrusted pin (outside content).
   * Set only on an agent's own turn, never a sub-agent's. Optional for replay.
   */
  pinned?: { title: string; text: string; tainted: boolean }[];
  /**
   * Routine runs only: where the run's result is delivered (the user's chat thread, or a room's
   * thread and id) and which routine it is. Unset for runs-only delivery and outside routines.
   * Optional for replay.
   */
  routineDelivery?: RoutineDeliveryContext;
  /**
   * Where the user reads this turn's reply, from the task's source event: 'web' for a user's
   * message from the web app (not unattended, not a routine), 'channel' for one from Slack, Teams,
   * email or SMS. Unset for agent messages, wakes, routines, sub-agents and unknown sources. Only
   * 'web' offers the magnet://upload link. Optional for replay.
   */
  replySurface?: 'web' | 'channel';
  /**
   * Work items the agent assigned, owns or waits on that another agent changed since the start of
   * the agent's previous task, at most 10, newest first. Set only when the agent has the work_item
   * show action and something changed. Optional for replay.
   */
  workItemsChanged?: WorkItemChange[];
  /** Set only on a sub-agent's turn: its depth and the tools it was granted. Optional for replay. */
  subAgent?: {
    depth: number;
    maxDepth: number;
    tools: { tool_id: string; actions: string[] }[];
    /** The sub-agent's own working folder, when it has one. Optional for replay. */
    workspace?: { path: string; branch?: string };
  };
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
  /** Taint labels stored with the turn; marks the reader only under GATE_MODE=enforce. */
  taint?: string[];
  /**
   * True only when the turn's row records that its `taint` was computed with every source
   * (`history.interaction_turn.taint_complete`). Absent or false: the labels may be missing
   * sources (legacy row, off/shadow), so a reader must not read an empty `taint` as clean.
   */
  taintComplete?: boolean;
  /** Where the turn's content came from; display only. */
  origin?: OriginEntry[];
}

/** One member of the room a turn runs in. */
export interface RoomMemberContext {
  /** The member's agent id, for a `magnet://agent/<id>` link in a reply; unset in old contexts. */
  id?: string;
  handle: string;
  title: string;
  description: string;
  self?: boolean;
  lead?: boolean;
}

/** Where a routine run's result is delivered, resolved at task start. */
export type RoutineDeliveryContext =
  | { kind: 'chat'; threadId: string; routineId: string; routineName: string }
  | { kind: 'room'; threadId: string; roomId: string; routineId: string; routineName: string };

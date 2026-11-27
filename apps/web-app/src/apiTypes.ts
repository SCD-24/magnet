import type { AgentMessageItem } from '@magnet/api-contract';

/** Signed-in user as returned by GET /v1/me. */
export interface Me {
  userId: string;
  username: string;
  defaultAgentId: string | null;
  /** Whether a model provider is connected; null when unknown. */
  modelProvidersReady: boolean | null;
  /**
   * Outcome of the first-agent bootstrap run by this request: 'created' when the Assistant was just
   * made, 'done' when nothing was needed, 'unavailable' or 'failed' when it could not run.
   * Absent from older backends.
   */
  agentBootstrap?: AgentBootstrapStatus;
  /** Whether the user may use the admin API; absent from older backends. */
  isAdmin?: boolean;
  /** The server's build; absent when the server has no version. */
  server?: { version: string; builtAt?: string };
  /**
   * License status; absent from older servers and when the server could not read it. Everyone
   * gets `state`; administrators also get the rest.
   */
  license?: unknown;
}

/** Where the server's license stands. */
export type LicenseState = 'trial' | 'unregistered' | 'valid' | 'grace' | 'expired' | 'invalid';

/** The license of this server, as the License page reads it; every field but `state` may be missing. */
export interface License {
  state: LicenseState;
  holder?: string | undefined;
  tier?: 'free' | 'evaluation' | 'paid' | undefined;
  /** Account band of the key; not enforced. */
  maxAccounts?: number | undefined;
  keyId?: string | undefined;
  /** ISO 8601 UTC. */
  expiresAt?: string | undefined;
  trialEndsAt?: string | undefined;
  graceEndsAt?: string | undefined;
  /** Random ID of this server, for the registration email. */
  instanceId?: string | undefined;
  keySource?: string | undefined;
}

/** Outcome of the first-agent bootstrap. */
export type AgentBootstrapStatus = 'created' | 'done' | 'unavailable' | 'failed';

/** Agent as returned by GET /v1/agents; it also returns the version and model pin. */
export interface Agent {
  id: string;
  handle: string;
  status: string;
  /** Role line the agent introduces itself with; absent from older backends. */
  title?: string;
  /** What the agent is for; empty when none was written. */
  description?: string;
  /** Instructions the agent follows on every turn; absent from older backends. */
  instructions?: string;
  modelClass?: string;
  version?: number | null;
  model_provider?: string | null;
  model_id?: string | null;
}

/** Page of agents. */
export interface AgentsPage {
  agents: Agent[];
  nextPageToken: string | null;
}

/** Event-log event as delivered by the API and the stream. */
export interface ApiEvent {
  id: string;
  agent_id?: string | null;
  task_id?: string | null;
  type: string;
  payload: Record<string, unknown>;
  occurred_at?: string;
  source?: string;
  trust?: string;
  /** Sub-agents of the event's task, on the events that open or close a task; absent when none. */
  sub_agents?: number;
}

/** Item of a thread's history and of the stream: an event-log event or an agent message. */
export type ThreadItem = ApiEvent | AgentMessageItem;

/** Page of thread events. */
export interface EventsPage {
  events: ThreadItem[];
  nextAfter: string | null;
}

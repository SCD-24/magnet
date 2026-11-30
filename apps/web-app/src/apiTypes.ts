import type { AgentEffort, AgentMessageItem } from '@magnet/api-contract';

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
export type LicenseState = 'unregistered' | 'active' | 'expired' | 'revoked' | 'invalid';

/** Why the state is `invalid`. */
export type LicenseInvalidReason =
  'malformed_key' | 'unknown_key' | 'bound_elsewhere' | 'clock_rollback';

/**
 * The license of this server, as the License page reads it. Members get only `state`; a field the
 * server sends as null or leaves out is undefined here.
 */
export interface License {
  state: LicenseState;
  /**
   * For `invalid`; also for `active` when the key in use was rejected or is malformed while the
   * lease of an earlier key still counts.
   */
  reason?: LicenseInvalidReason | undefined;
  /** Tier of the lease; `active` and `expired` only. */
  tier?: string | undefined;
  /** The account cap in force now. */
  maxAccounts?: number | undefined;
  /** key_id of the key in use; undefined when none is set or it is malformed. */
  keyId?: string | undefined;
  /** key_id the shown lease was issued for; differs from `keyId` after a key change. */
  leaseKeyId?: string | undefined;
  /** When the lease expires, ISO 8601 UTC; `active` and `expired` only. */
  expiresAt?: string | undefined;
  /**
   * Whether the last lease request succeeded; undefined before the first one and while the key in
   * use is missing or malformed (no request can be made with it).
   */
  lastRenewalOk?: boolean | undefined;
  /** ISO 8601 UTC. */
  lastAttemptAt?: string | undefined;
  /** ISO 8601 UTC. */
  lastSuccessAt?: string | undefined;
  /** Base URL from MAGNET_LICENSE_SERVER_URL; undefined when none is usable. */
  licenseServerUrl?: string | undefined;
  /** Random ID of this server. */
  instanceId?: string | undefined;
  /** `environment`, `settings` or `none`. */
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
  /** Reasoning effort; the server omits it when unset (the model's default). */
  effort?: AgentEffort | null;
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

/** Paging options of GET /v1/agents. */
export interface AgentsQuery {
  pageToken?: string;
  limit?: number;
  /** Also lists archived agents (`status: "archived"`). */
  includeArchived?: boolean;
}

/** Paging options of GET /v1/threads/:id/events. */
export interface EventsQuery {
  after?: string;
  limit?: number;
}

/** Options of GET /v1/agents/:id/threads. */
export interface AgentThreadsQuery {
  limit?: number;
  /** Also lists archived threads (sent as `include_archived`). */
  include_archived?: boolean;
}

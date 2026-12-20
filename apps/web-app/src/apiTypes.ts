import type { AgentEffort, AgentMessageItem } from '@magnet/api-contract';

export interface Me {
  userId: string;
  username: string;
  defaultAgentId: string | null;
  modelProvidersReady: boolean | null;
  agentBootstrap?: AgentBootstrapStatus;
  isAdmin?: boolean;
  server?: { version: string; builtAt?: string };
  license?: unknown;
}

export type LicenseState = 'unregistered' | 'active' | 'expired' | 'revoked' | 'invalid';

export type LicenseInvalidReason =
  'malformed_key' | 'unknown_key' | 'bound_elsewhere' | 'clock_rollback';

export interface License {
  state: LicenseState;
  reason?: LicenseInvalidReason | undefined;
  tier?: string | undefined;
  maxAccounts?: number | undefined;
  keyId?: string | undefined;
  leaseKeyId?: string | undefined;
  expiresAt?: string | undefined;
  lastRenewalOk?: boolean | undefined;
  lastAttemptAt?: string | undefined;
  lastSuccessAt?: string | undefined;
  licenseServerUrl?: string | undefined;
  instanceId?: string | undefined;
  keySource?: string | undefined;
}

export type AgentBootstrapStatus = 'created' | 'done' | 'unavailable' | 'failed';

export interface Agent {
  id: string;
  handle: string;
  status: string;
  title?: string;
  description?: string;
  instructions?: string;
  modelClass?: string;
  version?: number | null;
  model_provider?: string | null;
  model_id?: string | null;
  effort?: AgentEffort | null;
}

export interface AgentsPage {
  agents: Agent[];
  nextPageToken: string | null;
}

export interface ApiEvent {
  id: string;
  agent_id?: string | null;
  task_id?: string | null;
  type: string;
  payload: Record<string, unknown>;
  occurred_at?: string;
  source?: string;
  trust?: string;
  sub_agents?: number;
}

export type ThreadItem = ApiEvent | AgentMessageItem;

export interface EventsPage {
  events: ThreadItem[];
  nextAfter: string | null;
}

export interface AgentsQuery {
  pageToken?: string;
  limit?: number;
  includeArchived?: boolean;
}

export interface EventsQuery {
  after?: string;
  limit?: number;
}

export interface AgentThreadsQuery {
  limit?: number;
  include_archived?: boolean;
}

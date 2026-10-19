import type { AgentMessageItem, AgentThreadList } from '@magnet/api-contract';
import { agentsApi, type AgentsApi } from './agentsApi';
import type {
  ChannelIdentitiesPage,
  ChannelIdentity,
  ChannelLinkPreview,
  ChannelsApi,
  NotificationPrefs,
} from './channelTypes';
import { modelProvidersApi } from './modelProvidersApi';
import type { ModelProvidersApi } from './modelProviderTypes';
import { modelsApi, type ModelsApi } from './modelsApi';
import { roomsApi, type RoomsApi } from './roomsApi';
import { routinesApi, type RoutinesApi } from './routinesApi';

const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
/** HTTP status for a forbidden request. */
export const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_NO_CONTENT = 204;

/** Categories of API failure. */
export type ApiCode =
  | 'unauthorized'
  | 'not_provisioned'
  | 'validation'
  | 'too_large'
  | 'step_up_required'
  | 'conflict'
  | 'not_found'
  | 'unknown';

/** Error raised for any non-2xx response. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiCode;
  /** Server error string (e.g. 'already_decided'), kept for conflicts. */
  readonly reason: string;
  /** Parsed JSON error body, or null when there was none. */
  readonly body: unknown;

  constructor(status: number, code: ApiCode, reason = '', body: unknown = undefined) {
    super(`request failed (${status}, ${code})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.body = body;
  }
}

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
}

/** Item of a thread's history and of the stream: an event-log event or an agent message. */
export type ThreadItem = ApiEvent | AgentMessageItem;

/** Page of thread events. */
export interface EventsPage {
  events: ThreadItem[];
  nextAfter: string | null;
}

/** Body of POST /v1/messages. */
export interface PostMessageInput {
  threadId: string;
  text: string;
  targetAgentId?: string;
}

export type { CreateAgentInput, NewAgentRole } from './agentsApi';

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
}

/** Lifecycle state of an approval. */
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';

/** Action an agent wants to perform. */
export interface ApprovalAction {
  toolRef: string;
  destination: string;
  arguments: Record<string, unknown>;
}

/** Approval as returned by GET /v1/approvals. */
export interface Approval {
  id: string;
  taskId: string;
  agentId: string;
  threadId: string;
  action: ApprovalAction;
  riskClass: string;
  actionHash: string;
  status: ApprovalStatus;
  expiresAt: string;
  decidedAt: string | null;
}

/** Page of approvals. */
export interface ApprovalsPage {
  approvals: Approval[];
  nextAfter: string | null;
}

/** Filters of GET /v1/approvals. */
export interface ApprovalsQuery {
  threadId?: string;
  status?: ApprovalStatus;
  after?: string;
  limit?: number;
}

/** Body of POST /v1/approvals/:id/decision. */
export interface DecisionInput {
  approve: boolean;
  actionHash: string;
  alwaysAllow?: boolean;
}

/** Result of a decision. */
export interface DecisionResult {
  approved: boolean;
  ruleId: string | null;
  ruleError?: string;
}

export type {
  ChannelIdentitiesPage,
  ChannelIdentitiesQuery,
  ChannelIdentity,
  ChannelKind,
  ChannelLinkPreview,
  ChannelsApi,
  NotificationPrefs,
} from './channelTypes';
export type { ModelProvider, ModelProviderStatus, ModelProvidersApi } from './modelProviderTypes';

/** Backend access used by the UI. */
export interface Api
  extends AgentsApi, ChannelsApi, ModelsApi, ModelProvidersApi, RoomsApi, RoutinesApi {
  getMe(): Promise<Me>;
  listAgents(opts?: AgentsQuery): Promise<AgentsPage>;
  getThreadEvents(threadId: string, opts?: EventsQuery): Promise<EventsPage>;
  /** The caller's 1:1 threads with an agent, most recent activity first (rooms excluded). */
  listAgentThreads(agentId: string, opts?: AgentThreadsQuery): Promise<AgentThreadList>;
  postMessage(input: PostMessageInput): Promise<{ eventId: string }>;
  listApprovals(query?: ApprovalsQuery): Promise<ApprovalsPage>;
  decideApproval(id: string, input: DecisionInput): Promise<DecisionResult>;
}

/** Where to reach the backends and how to get the bearer token. */
export interface ApiConfig {
  apiUrl: string;
  ingestionUrl: string;
  getToken: () => string | null;
}

function codeFor(status: number, serverCode: unknown): ApiCode {
  const stepUp = status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN;
  if (stepUp && serverCode === 'step_up_required') return 'step_up_required';
  if (status === HTTP_UNAUTHORIZED) return 'unauthorized';
  if (status === HTTP_FORBIDDEN && serverCode === 'user_not_provisioned') return 'not_provisioned';
  if (status === HTTP_CONFLICT) return 'conflict';
  if (status === HTTP_NOT_FOUND) return 'not_found';
  if (status === HTTP_BAD_REQUEST) return 'validation';
  if (status === HTTP_TOO_LARGE) return 'too_large';
  return 'unknown';
}

function reasonOf(status: number, body: { code?: unknown; error?: unknown } | null): string {
  if (typeof body?.code === 'string') return body.code;
  // Model-provider routes report `{ error: code }`; auth statuses keep their own mapping.
  const auth = status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN;
  return !auth && typeof body?.error === 'string' ? body.error : '';
}

/** Converts a non-2xx response into an ApiError; the JSON error body's `code` is the reason. */
export async function toError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as {
    code?: unknown;
    error?: unknown;
    message?: unknown;
  } | null;
  const reason = reasonOf(res.status, body);
  return new ApiError(res.status, codeFor(res.status, body?.code), reason, body);
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Sends an authenticated JSON request and returns the parsed response.
 * @param config - base URLs and token getter.
 * @param url - absolute request URL.
 * @param body - optional JSON body.
 * @param method - HTTP method; defaults to GET, or POST with a body.
 * @returns the parsed response body.
 */
export async function send<T>(
  config: ApiConfig,
  url: string,
  body?: unknown,
  method: Method = body === undefined ? 'GET' : 'POST',
): Promise<T> {
  const token = config.getToken();
  if (!token) throw new ApiError(HTTP_UNAUTHORIZED, 'unauthorized');
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  const init: RequestInit = { headers, method };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (!res.ok) throw await toError(res);
  if (res.status === HTTP_NO_CONTENT) return undefined as T;
  return (await res.json()) as T;
}

function withQuery(base: string, params: object): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const text = query.toString();
  return text ? `${base}?${text}` : base;
}

type Ok = { ok: boolean };

function identityUrl(base: string, id: string): string {
  return `${base}/channel-identities/${encodeURIComponent(id)}`;
}

function prefsUrl(base: string, agentId: string): string {
  return `${base}/agents/${encodeURIComponent(agentId)}/notification-prefs`;
}

function channelsApi(config: ApiConfig): ChannelsApi {
  const base = `${config.apiUrl}/v1`;
  const identity = (id: string): string => identityUrl(base, id);
  const prefs = (agentId: string): string => prefsUrl(base, agentId);
  return {
    listChannelIdentities: (opts = {}) => {
      return send<ChannelIdentitiesPage>(config, withQuery(`${base}/channel-identities`, opts));
    },
    previewChannelLink: (code) => {
      return send<ChannelLinkPreview>(config, `${base}/channel-links/preview`, { code });
    },
    confirmChannelLink: (code) => {
      const url = `${base}/channel-links/confirm`;
      return send<{ identity: ChannelIdentity | null }>(config, url, { code });
    },
    unlinkChannelIdentity: (id) => send<Ok>(config, identity(id), undefined, 'DELETE'),
    setDefaultChannelIdentity: (id) => send<Ok>(config, `${identity(id)}/default`, {}, 'POST'),
    getNotificationPrefs: (agentId) => send<NotificationPrefs>(config, prefs(agentId)),
    putNotificationPrefs: (agentId, body) => {
      return send<NotificationPrefs>(config, prefs(agentId), body, 'PUT');
    },
  };
}

type Split = AgentsApi & ChannelsApi & ModelsApi & ModelProvidersApi & RoomsApi & RoutinesApi;

function listAgentsPage(config: ApiConfig, opts: AgentsQuery = {}): Promise<AgentsPage> {
  const { includeArchived, ...rest } = opts;
  const query = { ...rest, include_archived: includeArchived === true ? true : undefined };
  return send<AgentsPage>(config, withQuery(`${config.apiUrl}/v1/agents`, query));
}

function coreApi(config: ApiConfig): Omit<Api, keyof Split> {
  const { apiUrl, ingestionUrl } = config;
  return {
    getMe: () => send<Me>(config, `${apiUrl}/v1/me`),
    listAgents: (opts) => listAgentsPage(config, opts),
    getThreadEvents: (threadId, opts = {}) => {
      const path = `/v1/threads/${encodeURIComponent(threadId)}/events`;
      return send<EventsPage>(config, withQuery(`${apiUrl}${path}`, opts));
    },
    listAgentThreads: (agentId, opts = {}) => {
      const path = `/v1/agents/${encodeURIComponent(agentId)}/threads`;
      return send<AgentThreadList>(config, withQuery(`${apiUrl}${path}`, opts));
    },
    postMessage: (input) => send<{ eventId: string }>(config, `${ingestionUrl}/v1/messages`, input),
    listApprovals: (query = {}) => {
      return send<ApprovalsPage>(config, withQuery(`${apiUrl}/v1/approvals`, query));
    },
    decideApproval: (id, input) => {
      const path = `/v1/approvals/${encodeURIComponent(id)}/decision`;
      return send<DecisionResult>(config, `${apiUrl}${path}`, input);
    },
  };
}

/**
 * Creates the backend client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the API client.
 */
export function createApi(config: ApiConfig): Api {
  return {
    ...coreApi(config),
    ...agentsApi(config),
    ...channelsApi(config),
    ...modelsApi(config),
    ...modelProvidersApi(config),
    ...roomsApi(config),
    ...routinesApi(config),
  };
}

const ERROR_TEXT: Record<ApiCode, string> = {
  unauthorized: 'Your session expired. Sign in again.',
  not_provisioned: 'Your account is not set up yet.',
  validation: 'That message was rejected. Check it and try again.',
  too_large: 'That message is too long.',
  step_up_required: 'Confirm it is you to continue.',
  conflict: 'That request was already handled.',
  not_found: 'That request no longer exists.',
  unknown: 'Could not send your message.',
};

/**
 * Turns a failure into a user-facing sentence.
 * @param error - the thrown value.
 * @returns text safe to show in the UI.
 */
export function describeApiError(error: unknown): string {
  return ERROR_TEXT[error instanceof ApiError ? error.code : 'unknown'];
}

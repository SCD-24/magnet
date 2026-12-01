import type {
  AgentThreadList,
  CancelTasksResponse,
  SubAgentsResponse,
  TaskStatusResponse,
} from '@magnet/api-contract';
import { agentsApi, type AgentsApi } from './agentsApi';
import { isUnsupportedNow, UNSUPPORTED_TEXT } from './apiErrors';
import { OVER_LIMIT_TEXT } from './chat/messageLimit';
import type { PostMessageInput } from './messageInput';
import { channelsApi } from './channelsApi';
import { gateApi, type GateApi } from './gateApi';
import type { ApprovalsPage, ApprovalsQuery, DecisionInput, DecisionResult } from './approvalTypes';
import type { ChannelsApi } from './channelTypes';
import { modelProvidersApi } from './modelProvidersApi';
import type { ModelProvidersApi } from './modelProviderTypes';
import { modelsApi, type ModelsApi } from './modelsApi';
import { roomsApi, type RoomsApi } from './roomsApi';
import { routinesApi, type RoutinesApi } from './routinesApi';
import { subAgentsApi } from './subAgentsApi';
import { threadPagesApi, type ThreadPagesApi } from './threadPagesApi';
import { secretsApi, type SecretsApi } from './secretsApi';
import { agentSkillsApi, type AgentSkillsApi } from './skills/skillsApi';
import { setupsApi, type SetupsApi } from './agents/setupsApi';
import { plansApi, type PlansApi } from './plans/plansApi';
import { knowledgeApi, type KnowledgeApi } from './knowledge/knowledgeApi';
import type {
  AgentsPage,
  AgentsQuery,
  AgentThreadsQuery,
  EventsPage,
  EventsQuery,
  Me,
} from './apiTypes';
import { sendTaskFeedback, type TaskVerdict } from './brain/taskFeedbackApi';
import { getTaskStatus } from './chat/taskStatusApi';
import { cancelTasks } from './taskCancelApi';
import { agentMemoryApi, type AgentMemoryApi } from './chat/agentMemoryApi';
import type { ThreadsApi } from './chat/threadsApi';
import type { FeedbackApi } from './feedbackApi';
import type { AgentEffortApi } from './agentEffortApi';
import { chatClientsApi } from './chatClientsApi';
import { brainApi, type BrainSettingsApi } from './brain/brainApi';
import { answerQuestion } from './questionsApi';
import { withQuery } from './withQuery';

const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
/** HTTP status for a forbidden request. */
export const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_SERVICE_UNAVAILABLE = 503;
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
  | 'auth_unavailable'
  | 'account_pending'
  | 'account_rejected'
  | 'account_suspended'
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

/**
 * Tells whether an error means the session expired: an ApiError with code 'unauthorized'.
 * @param error any thrown value
 * @returns true only for an ApiError whose code is 'unauthorized'
 */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

export type {
  AgentBootstrapStatus,
  Agent,
  AgentsPage,
  ApiEvent,
  ThreadItem,
  EventsPage,
  Me,
  AgentsQuery,
  EventsQuery,
  AgentThreadsQuery,
} from './apiTypes';

export type { AttachmentRef, PostMessageInput } from './messageInput';

export type { HistoryPage, HistoryQuery, LatestHistoryPage } from './threadPagesApi';

export type { CreateAgentInput, NewAgentRole } from './agentsApi';

export type {
  Approval,
  ApprovalAction,
  ApprovalOrigin,
  ApprovalStatus,
  ApprovalsPage,
  ApprovalsQuery,
  DecisionInput,
  DecisionResult,
  DecisionScope,
} from './approvalTypes';

export type {
  ChannelIdentitiesPage,
  ChannelIdentitiesQuery,
  ChannelIdentity,
  ChannelKind,
  ChannelLinkPreview,
  ChannelsApi,
  NotificationPrefs,
} from './channelTypes';
export type {
  ModelProvider,
  ModelProvidersApi,
  ModelProvidersList,
  ModelProviderStatus,
  WebSearchConnection,
  WebSearchStatus,
} from './modelProviderTypes';

/** Backend access used by the UI. */
export interface Api
  extends
    AgentsApi,
    AgentSkillsApi,
    ChannelsApi,
    ModelsApi,
    ModelProvidersApi,
    RoomsApi,
    RoutinesApi,
    SetupsApi,
    PlansApi,
    KnowledgeApi,
    ThreadPagesApi {
  getMe(): Promise<Me>;
  listAgents(opts?: AgentsQuery): Promise<AgentsPage>;
  getThreadEvents(threadId: string, opts?: EventsQuery): Promise<EventsPage>;
  /** The caller's 1:1 threads with an agent, most recent activity first (rooms excluded). */
  listAgentThreads(agentId: string, opts?: AgentThreadsQuery): Promise<AgentThreadList>;
  postMessage(input: PostMessageInput): Promise<{ eventId: string }>;
  listApprovals(query?: ApprovalsQuery): Promise<ApprovalsPage>;
  decideApproval(id: string, input: DecisionInput): Promise<DecisionResult>;
  /** Casts a thumbs verdict on a finished task; resolves the stored one. Optional for partial fakes. */
  taskFeedback?: (taskId: string, verdict: TaskVerdict) => Promise<TaskVerdict>;
  /** Reads the progress summary of a task (the 'Ask for status' of a queued message). Optional for partial fakes. */
  taskStatus?: (taskId: string) => Promise<TaskStatusResponse>;
  /** Answers an agent's question (POST /v1/questions/:id/answer, proposed on #942). Optional for partial fakes. */
  answerQuestion?: (questionId: string, optionIds: string[]) => Promise<void>;
  /** Asks to stop the caller's tasks; each ends with task.cancelled. Optional for partial fakes. */
  cancelTasks?: (taskIds: string[]) => Promise<CancelTasksResponse>;
  /** The sub-agents of a task, running or ended. Optional for partial fakes. */
  listSubAgents?: (taskId: string) => Promise<SubAgentsResponse>;
  /** Always set by createApi; optional so partial Api fakes need no secrets client. */
  secrets?: SecretsApi;
  /** Always set by createApi; without it the destination gate reads as off. */
  gate?: GateApi;
  /** Always set by createApi; optional so partial Api fakes need no memory client. */
  memories?: AgentMemoryApi;
  /** Always set by createApi; optional so partial Api fakes need no effort client. */
  agentEffort?: AgentEffortApi;
  /** Always set by createApi; optional so partial Api fakes need no thread client. */
  threads?: ThreadsApi;
  /** Always set by createApi; optional so partial Api fakes need no feedback client. */
  feedback?: FeedbackApi;
  /** Always set by createApi; optional so partial Api fakes need no brain client. */
  brain?: Pick<BrainSettingsApi, 'getAgentMode' | 'setAgentMode'>;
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
  if (status === HTTP_FORBIDDEN && serverCode === 'account_pending') return 'account_pending';
  if (status === HTTP_FORBIDDEN && serverCode === 'account_rejected') return 'account_rejected';
  if (status === HTTP_FORBIDDEN && serverCode === 'account_suspended') return 'account_suspended';
  if (status === HTTP_CONFLICT) return 'conflict';
  if (status === HTTP_NOT_FOUND) return 'not_found';
  if (status === HTTP_BAD_REQUEST) return 'validation';
  if (status === HTTP_TOO_LARGE) return 'too_large';
  if (status === HTTP_SERVICE_UNAVAILABLE && serverCode === 'auth_unavailable')
    return 'auth_unavailable';
  return 'unknown';
}

function reasonOf(status: number, body: { code?: unknown; error?: unknown } | null): string {
  if (typeof body?.code === 'string') return body.code;
  // Model-provider routes report `{ error: code }`; auth statuses keep their own mapping.
  const auth = status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN;
  return !auth && typeof body?.error === 'string' ? body.error : '';
}

const TOO_MANY_ACTIONS = {
  agent:
    'This would give the agent more than 120 tool actions. Turn off tools it does not need or remove a setup first.',
  defaults: 'New agents can start with at most 120 tool actions. Turn another tool off first.',
};
/** The client copy for a `too_many_actions` error, else undefined; never the server's text. */
export function tooManyActionsCopy(error: unknown, of: keyof typeof TOO_MANY_ACTIONS = 'agent') {
  const refused = error instanceof ApiError && error.reason === 'too_many_actions';
  return refused ? TOO_MANY_ACTIONS[of] : undefined;
}

/** Converts a status and parsed JSON error body (or null) into an ApiError; `code` is the reason. */
export function errorOf(status: number, parsed: unknown): ApiError {
  const body = parsed as { code?: unknown; error?: unknown } | null;
  const serverCode = body?.code ?? (status === HTTP_FORBIDDEN ? body?.error : undefined);
  return new ApiError(status, codeFor(status, serverCode), reasonOf(status, body), body);
}

/** Converts a non-2xx response into an ApiError; the JSON error body's `code` is the reason. */
export async function toError(res: Response): Promise<ApiError> {
  return errorOf(res.status, await res.json().catch(() => null));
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

export { withQuery };

type Split = AgentsApi &
  AgentSkillsApi &
  ChannelsApi &
  ModelsApi &
  ModelProvidersApi &
  RoomsApi &
  RoutinesApi &
  SetupsApi &
  PlansApi &
  KnowledgeApi &
  ThreadPagesApi;

function listAgentsPage(config: ApiConfig, opts: AgentsQuery = {}): Promise<AgentsPage> {
  const { includeArchived, ...rest } = opts;
  const query = { ...rest, include_archived: includeArchived === true ? true : undefined };
  return send<AgentsPage>(config, withQuery(`${config.apiUrl}/v1/agents`, query));
}

/** The per-task calls: the thumbs verdict and the status read. */
function taskApi(config: ApiConfig): Pick<Api, 'taskFeedback' | 'taskStatus'> {
  return {
    taskFeedback: (taskId, verdict) =>
      sendTaskFeedback(config, taskId, verdict).then((response) => response.verdict),
    taskStatus: (taskId) => getTaskStatus(config, taskId),
  };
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
    ...taskApi(config),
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
    ...agentSkillsApi(config),
    ...channelsApi(config),
    ...modelsApi(config),
    ...modelProvidersApi(config),
    ...roomsApi(config),
    ...routinesApi(config),
    ...setupsApi(config),
    ...plansApi(config),
    ...knowledgeApi(config),
    ...subAgentsApi(config),
    ...threadPagesApi(config),
    cancelTasks: (taskIds) => cancelTasks(config, taskIds),
    answerQuestion: (id, optionIds) => answerQuestion(config, id, optionIds),
    secrets: secretsApi(config),
    gate: gateApi(config),
    memories: agentMemoryApi(config),
    ...chatClientsApi(config),
    brain: brainApi(config),
  };
}

const ERROR_TEXT: Record<ApiCode, string> = {
  unauthorized: 'Your session expired. Sign in again.',
  not_provisioned: 'Your account is not set up yet.',
  validation: 'That message was rejected. Check it and try again.',
  too_large: OVER_LIMIT_TEXT,
  step_up_required: 'Confirm it is you to continue.',
  conflict: 'That request was already handled.',
  not_found: 'That request no longer exists.',
  auth_unavailable: 'Sign-in service is temporarily unavailable. Try again in a moment.',
  account_pending: 'Your account is awaiting approval.',
  account_rejected: 'Your account does not have access.',
  account_suspended: 'Your account is suspended.',
  unknown: 'Could not send your message.',
};

/**
 * True for a 400 invalid_body that names the message text (`fields.text`). The composer stops
 * empty drafts, so for a chat message the remaining cause is a text over the length limit.
 */
function isTextRejected(error: ApiError): boolean {
  if (error.status !== HTTP_BAD_REQUEST || error.reason !== 'invalid_body') return false;
  const fields = (error.body as { fields?: { text?: unknown } } | null)?.fields;
  return Array.isArray(fields?.text) && fields.text.length > 0;
}

/**
 * Turns a failure into a user-facing sentence.
 * @param error - the thrown value.
 * @returns text safe to show in the UI.
 */
export function describeApiError(error: unknown): string {
  const unsupported = error instanceof ApiError && isUnsupportedNow(error.status, error.body);
  if (unsupported) return UNSUPPORTED_TEXT;
  if (error instanceof ApiError && isTextRejected(error)) return OVER_LIMIT_TEXT;
  return ERROR_TEXT[error instanceof ApiError ? error.code : 'unknown'];
}

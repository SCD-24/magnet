const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_LARGE = 413;

/** Categories of API failure. */
export type ApiCode = 'unauthorized' | 'not_provisioned' | 'validation' | 'too_large' | 'unknown';

/** Error raised for any non-2xx response. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiCode;

  constructor(status: number, code: ApiCode) {
    super(`request failed (${status}, ${code})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** Signed-in user as returned by GET /v1/me. */
export interface Me {
  userId: string;
  username: string;
  defaultAgentId: string | null;
}

/** Agent as returned by GET /v1/agents. */
export interface Agent {
  id: string;
  handle: string;
  status: string;
  modelClass?: string;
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

/** Page of thread events. */
export interface EventsPage {
  events: ApiEvent[];
  nextAfter: string | null;
}

/** Body of POST /v1/messages. */
export interface PostMessageInput {
  threadId: string;
  text: string;
  targetAgentId?: string;
}

/** Paging options of GET /v1/agents. */
export interface AgentsQuery {
  pageToken?: string;
  limit?: number;
}

/** Paging options of GET /v1/threads/:id/events. */
export interface EventsQuery {
  after?: string;
  limit?: number;
}

/** Backend access used by the UI. */
export interface Api {
  getMe(): Promise<Me>;
  listAgents(opts?: AgentsQuery): Promise<AgentsPage>;
  getThreadEvents(threadId: string, opts?: EventsQuery): Promise<EventsPage>;
  postMessage(input: PostMessageInput): Promise<{ eventId: string }>;
}

/** Where to reach the backends and how to get the bearer token. */
export interface ApiConfig {
  apiUrl: string;
  ingestionUrl: string;
  getToken: () => string | null;
}

function codeFor(status: number, error: unknown): ApiCode {
  if (status === HTTP_UNAUTHORIZED) return 'unauthorized';
  if (status === HTTP_FORBIDDEN && error === 'user_not_provisioned') return 'not_provisioned';
  if (status === HTTP_BAD_REQUEST) return 'validation';
  if (status === HTTP_TOO_LARGE) return 'too_large';
  return 'unknown';
}

async function toError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return new ApiError(res.status, codeFor(res.status, body?.error));
}

async function send<T>(config: ApiConfig, url: string, body?: unknown): Promise<T> {
  const token = config.getToken();
  if (!token) throw new ApiError(HTTP_UNAUTHORIZED, 'unauthorized');
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  const init: RequestInit = { headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.method = 'POST';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (!res.ok) throw await toError(res);
  return (await res.json()) as T;
}

function withQuery(base: string, params: AgentsQuery | EventsQuery): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const text = query.toString();
  return text ? `${base}?${text}` : base;
}

/**
 * Creates the backend client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the API client.
 */
export function createApi(config: ApiConfig): Api {
  const { apiUrl, ingestionUrl } = config;
  return {
    getMe: () => send<Me>(config, `${apiUrl}/v1/me`),
    listAgents: (opts = {}) => {
      return send<AgentsPage>(config, withQuery(`${apiUrl}/v1/agents`, opts));
    },
    getThreadEvents: (threadId, opts = {}) => {
      const path = `/v1/threads/${encodeURIComponent(threadId)}/events`;
      return send<EventsPage>(config, withQuery(`${apiUrl}${path}`, opts));
    },
    postMessage: (input) => {
      return send<{ eventId: string }>(config, `${ingestionUrl}/v1/messages`, input);
    },
  };
}

const ERROR_TEXT: Record<ApiCode, string> = {
  unauthorized: 'Your session expired. Sign in again.',
  not_provisioned: 'Your account is not set up yet.',
  validation: 'That message was rejected. Check it and try again.',
  too_large: 'That message is too long.',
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

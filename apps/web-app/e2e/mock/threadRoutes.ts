import { ForkThread, PatchThread, type ThreadState } from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { historyBody } from './history.js';
import {
  STATUS_ACCEPTED,
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_CREATED,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { AGENT_A_ID, FIXED_TIME, fixtureId } from './ids.js';
import {
  ROOM_ID,
  addThread,
  compactedEvent,
  listThreads,
  seedThreads,
  threadOf,
  type MockThread,
} from './threadStore.js';

const AGENT_THREADS = /^\/v1\/agents\/([^/]+)\/threads$/;
const THREAD_ROUTE = /^\/v1\/threads\/([^/:]+)(\/state|\/events|\/context|:fork|:compact)?$/;
const CONTEXT_WINDOW = 200_000;
const INPUT_TOKENS = 50_000;

let forks = 0;

interface Call {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  thread: MockThread;
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return undefined;
  }
}

const invalid = (res: ServerResponse): void =>
  sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request' });

function patched(state: ThreadState, patch: PatchThread): ThreadState {
  const { title = state.title, goal = state.goal, archived } = patch;
  const stamp = archived === undefined ? state.archived_at : archived ? FIXED_TIME : null;
  return { ...state, title, goal, archived_at: stamp, version: state.version + 1 };
}

async function patch({ req, res, thread }: Call): Promise<void> {
  const body = PatchThread.safeParse(parse(await readBody(req)));
  if (!body.success) return invalid(res);
  const room = thread.state.thread_id === ROOM_ID;
  if (room && (body.data.title !== undefined || body.data.archived !== undefined)) {
    return invalid(res);
  }
  if (body.data.expected_version !== thread.state.version) {
    return sendJson(res, STATUS_CONFLICT, { code: 'version_conflict', state: thread.state });
  }
  thread.state = patched(thread.state, body.data);
  sendJson(res, STATUS_OK, thread.state);
}

/** The fork point: a reply's own time; a user message also keeps the reply that follows it. */
function cutoffOf({ events }: MockThread, messageId: string): string | undefined {
  const at = events.findIndex((e) => e.id === messageId);
  const message = events[at];
  if (!message || !['message.received', 'agent.reply'].includes(message.type)) return undefined;
  if (message.type === 'agent.reply') return message.occurred_at;
  const reply = events.slice(at).find((e) => e.type === 'agent.reply');
  return (reply ?? message).occurred_at;
}

async function fork({ req, res, thread }: Call): Promise<void> {
  const body = ForkThread.safeParse(parse(await readBody(req)));
  if (!body.success) return invalid(res);
  const { agentId, atMessageId } = body.data;
  const cutoff = cutoffOf(thread, atMessageId);
  if (agentId !== thread.state.agent_id || !cutoff) {
    return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  }
  const threadId = fixtureId('cmdfork', (forks += 1));
  const title = `Fork of ${thread.state.title ?? 'chat'}`;
  const parent = { parent_thread_id: thread.state.thread_id, parent_cutoff_at: cutoff };
  addThread({ thread_id: threadId, agent_id: agentId, title, version: 1, ...parent });
  sendJson(res, STATUS_CREATED, { threadId });
}

/** Records the request and appends thread.compacted, which a spec pushes on its stream. */
async function compact({ req, res, thread }: Call): Promise<void> {
  const body = parse(await readBody(req)) as { agentId?: string } | undefined;
  const threadId = thread.state.thread_id;
  thread.events.push(compactedEvent(threadId));
  const agentId = body?.agentId ?? thread.state.agent_id;
  sendJson(res, STATUS_ACCEPTED, { threadId, agentId });
}

/** Context use; a room's window is the assumed one, so it reads as estimated. */
function usage({ state }: MockThread): unknown {
  return {
    inputTokens: INPUT_TOKENS,
    contextWindow: CONTEXT_WINDOW,
    model: 'claude-sonnet-4',
    at: FIXED_TIME,
    estimated: state.thread_id === ROOM_ID,
  };
}

const READS: Readonly<Record<string, (call: Call) => unknown>> = {
  '/state': ({ thread }) => thread.state,
  '/context': ({ thread }) => usage(thread),
  '/events': ({ thread, url }) => historyBody(thread.events, url),
};

const WRITES: Readonly<Record<string, (call: Call) => Promise<void>>> = {
  'PATCH ': patch,
  'POST :fork': fork,
  'POST :compact': compact,
};

function threadRoute(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const [, id = '', suffix = ''] = THREAD_ROUTE.exec(url.pathname) ?? [];
  const thread = threadOf(decodeURIComponent(id));
  if (!thread) return false;
  const call = { req, res, url, thread };
  const read = req.method === 'GET' ? READS[suffix] : undefined;
  const write = WRITES[`${req.method ?? ''} ${suffix}`];
  if (read) sendJson(res, STATUS_OK, read(call));
  else if (write) void write(call);
  return Boolean(read ?? write);
}

/**
 * The thread list, state, patch, fork, compact, context and history routes, for seeded and forked
 * threads only: every other spec keeps the routes it had.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when answered.
 */
export const handleThreadRoutes: Handler = (req, res, url) => {
  const agent = req.method === 'GET' ? AGENT_THREADS.exec(url.pathname) : null;
  const all = url.searchParams.get('include_archived') === 'true';
  const threads = agent && listThreads(decodeURIComponent(agent[1] ?? AGENT_A_ID), all);
  if (threads) sendJson(res, STATUS_OK, { threads });
  return Boolean(threads) || threadRoute(req, res, url);
};

/**
 * Test-only route: POST /__mock/threads seeds the chats and the room history of threadStore.ts;
 * POST /__mock/reset drops them.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route is this control.
 */
export const handleThreadControl: Handler = (req, res, url) => {
  if (req.method !== 'POST' || url.pathname !== '/__mock/threads') return false;
  seedThreads();
  res.writeHead(STATUS_NO_CONTENT).end();
  return true;
};

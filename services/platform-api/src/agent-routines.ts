/**
 * Internal listener handler for agent-initiated routine mutations. agent-worker (untrusted)
 * forwards a `routines` tool call the Policy Guard ALLOWed; this handler re-checks the Guard's
 * stored decision, claims it once in scheduling.routine_action and runs the unchanged routine
 * store as platform_api_routines, all in one user-context transaction.
 */
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import {
  RoutineStoreError,
  createRoutine,
  deleteRoutine,
  updateRoutine,
  withUserContext,
} from '@magnet/db';
import type { RoutineDelivery, RoutineJson, RoutinePatch } from '@magnet/db';
import {
  ROUTINE_MUTATION_ACTIONS,
  actionHash,
  routineActionEnvelope,
  routineActionRequestSchema,
} from '@magnet/runtime-contracts';
import type {
  RoutineActionRequest,
  RoutineActionResponse,
  RoutineMutationAction,
} from '@magnet/runtime-contracts';
import {
  BodyTooLargeError,
  httpPeerSpiffeId,
  readJsonBody,
  sendJson,
  spiffeId,
} from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';

/** Route of the internal listener: POST one routine mutation. */
export const ROUTINE_ACTIONS_PATH = '/v1/routine-actions';
/** A decision older than this (seconds) may not be executed for the first time. */
export const FIRST_EXECUTION_MAX_AGE_SECONDS = 900;
/** Tool error of create and resume from a routine run: a routine may not spawn routines. */
export const ROUTINES_UNATTENDED_TEXT =
  'routines_unattended: routines cannot be created or resumed in an unattended run; ask the user in chat';
/** Tool error when the routine store failed; nothing was changed. */
export const ROUTINES_FAILED_TEXT =
  'routines_failed: the routine store is unavailable; nothing was changed, try again later';
/** Tool error when the stored decision does not authorize the request. */
export const DECISION_INVALID_TEXT =
  'decision_invalid: the policy decision does not authorize this action';
/** Tool error when a first execution comes too late after the decision. */
export const DECISION_EXPIRED_TEXT =
  'decision_expired: the policy decision is too old to execute; propose the action again';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
const HTTP_INTERNAL_ERROR = 500;
/** Prompt up to 16384 characters, each up to 4 bytes of UTF-8, plus the other fields. */
const MAX_BODY_BYTES = 80_000;

const ROLE_SQL = 'SET LOCAL ROLE platform_api_routines';
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
const DECISION_SQL = `SELECT user_id, agent_id, task_id, request_id, tool_ref, action_hash, outcome,
  superseded_at IS NULL AS is_current,
  decided_at > now() - make_interval(secs => $2::double precision) AS is_fresh
  FROM policy.policy_decision WHERE id = $1`;
const CLAIM_SQL = 'SELECT result FROM scheduling.routine_action WHERE decision_id = $1';
const INSERT_CLAIM_SQL = `INSERT INTO scheduling.routine_action (decision_id, user_id, agent_id, result)
  VALUES ($1, $2, $3, $4::jsonb)`;
const TASK_SQL = 'SELECT routine_id FROM runtime.task WHERE id = $1';

/** Tool ref of a stored mutation decision; capture 1 is the action. */
const STORED_TOOL_REF = new RegExp(`^routines@\\d+:(${ROUTINE_MUTATION_ACTIONS.join('|')})$`);
/** Actions that would start unattended work and so need a user in the loop. */
const ATTENDED_ONLY: ReadonlySet<RoutineMutationAction> = new Set(['create', 'resume']);

/** Dependencies of the internal routine-actions handler. */
export interface AgentRoutinesDeps {
  pool: pg.Pool;
  logger: Logger;
  /** Permitted caller SPIFFE IDs; defaults to agent-worker. */
  allowedCallers?: string[];
}

/** HTTP status plus the response body. */
interface Outcome {
  status: number;
  body: RoutineActionResponse;
}

/** The stored decision columns this handler re-checks. */
interface DecisionRow {
  user_id: string;
  agent_id: string;
  task_id: string;
  request_id: string | null;
  tool_ref: string | null;
  action_hash: Buffer;
  outcome: string;
  is_current: boolean;
  is_fresh: boolean;
}

/** A verification failure: rolls the transaction back and answers `text`. */
class Refusal extends Error {
  /** @param status - HTTP status. @param text - tool error. @param reason - logged cause. */
  constructor(
    readonly status: number,
    readonly text: string,
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'Refusal';
  }
}

const refused = (status: number, text: string): Outcome => ({
  status,
  body: { ok: false, text },
});

type Handler = (c: pg.PoolClient, r: RoutineActionRequest) => Promise<unknown>;

const text = (args: Record<string, unknown>, key: string): string | undefined => {
  const v = args[key];
  return typeof v === 'string' ? v : undefined;
};

const author = (r: RoutineActionRequest) => `agent:${r.agentId}` as const;

/** The tool's `delivery` and `room_id` as store fields; the store validates the values. */
const delivery = (args: Record<string, unknown>) => ({
  delivery: text(args, 'delivery') as RoutineDelivery | undefined,
  deliveryRoomId: text(args, 'room_id'),
});

/** The model-facing view of a routine; `room_id` (as the tool names it) only for room delivery. */
function view(r: RoutineJson) {
  const { id, name, cron, timezone, enabled, next_fire_at, prompt } = r;
  const room = r.delivery === 'room' ? { room_id: r.delivery_room_id } : {};
  return { id, name, cron, timezone, enabled, next_fire_at, prompt, delivery: r.delivery, ...room };
}

async function create(c: pg.PoolClient, r: RoutineActionRequest) {
  const args = r.arguments;
  const routine = await createRoutine(c, {
    ...{ userId: r.userId, agentId: r.agentId, kind: 'schedule', eventFilter: null },
    ...{ name: text(args, 'name') ?? '', cron: text(args, 'cron') ?? '' },
    ...{ timezone: text(args, 'timezone') ?? '', prompt: text(args, 'prompt') ?? '' },
    enabled: args['enabled'] !== false,
    ...delivery(args),
    promptAuthor: author(r),
    requestId: r.requestId,
  });
  return { routine: view(routine) };
}

async function patchRoutine(c: pg.PoolClient, r: RoutineActionRequest, patch: RoutinePatch) {
  const routineId = text(r.arguments, 'routine_id') ?? '';
  const scope = { userId: r.userId, agentId: r.agentId, routineId };
  const routine = await updateRoutine(c, { ...scope, patch, promptAuthor: author(r) });
  return { routine: view(routine) };
}

function update(c: pg.PoolClient, r: RoutineActionRequest) {
  const args = r.arguments;
  const patch: RoutinePatch = {
    ...{ name: text(args, 'name'), cron: text(args, 'cron') },
    ...{ timezone: text(args, 'timezone'), prompt: text(args, 'prompt') },
    ...delivery(args),
  };
  return patchRoutine(c, r, patch);
}

async function remove(c: pg.PoolClient, r: RoutineActionRequest) {
  const routineId = text(r.arguments, 'routine_id') ?? '';
  await deleteRoutine(c, { userId: r.userId, agentId: r.agentId, routineId });
  return { deleted: routineId };
}

const HANDLERS: Record<RoutineMutationAction, Handler> = {
  create,
  update,
  pause: (c, r) => patchRoutine(c, r, { enabled: false }),
  resume: (c, r) => patchRoutine(c, r, { enabled: true }),
  delete: remove,
};

/** The action of a stored tool ref, or undefined when it is not a routine mutation. */
function storedAction(toolRef: string | null): RoutineMutationAction | undefined {
  const match = toolRef === null ? null : STORED_TOOL_REF.exec(toolRef);
  return match?.[1] as RoutineMutationAction | undefined;
}

/** True when the stored decision row names exactly this request. */
function sameIds(row: DecisionRow, r: RoutineActionRequest): boolean {
  return (
    row.user_id === r.userId &&
    row.agent_id === r.agentId &&
    row.task_id === r.taskId &&
    row.request_id === r.requestId &&
    row.tool_ref === r.toolRef
  );
}

/**
 * Load the Guard's decision and check it is a current ALLOW for exactly this request.
 * @returns the row and the action derived from the STORED tool ref.
 * @throws Refusal when it is missing, not allow, superseded, mismatched or not a mutation.
 */
async function loadDecision(
  c: pg.PoolClient,
  r: RoutineActionRequest,
): Promise<{ row: DecisionRow; action: RoutineMutationAction }> {
  const found = await c.query<DecisionRow>(DECISION_SQL, [
    r.decisionId,
    FIRST_EXECUTION_MAX_AGE_SECONDS,
  ]);
  const row = found.rows[0];
  if (row === undefined) throw new Refusal(HTTP_FORBIDDEN, DECISION_INVALID_TEXT, 'missing');
  if (row.outcome !== 'allow')
    throw new Refusal(HTTP_FORBIDDEN, DECISION_INVALID_TEXT, 'not_allow');
  if (!row.is_current) throw new Refusal(HTTP_FORBIDDEN, DECISION_INVALID_TEXT, 'superseded');
  if (!sameIds(row, r)) throw new Refusal(HTTP_FORBIDDEN, DECISION_INVALID_TEXT, 'mismatch');
  const action = storedAction(row.tool_ref);
  if (action === undefined) {
    throw new Refusal(HTTP_FORBIDDEN, DECISION_INVALID_TEXT, 'unknown_action');
  }
  return { row, action };
}

/** The result a previous execution of this decision stored, or undefined for a first one. */
async function storedResult(
  c: pg.PoolClient,
  decisionId: string,
): Promise<{ result: unknown } | undefined> {
  const found = await c.query<{ result: unknown }>(CLAIM_SQL, [decisionId]);
  const row = found.rows[0];
  return row === undefined ? undefined : { result: row.result };
}

/** True when the request's envelope hashes to the decision's stored Action Hash. */
async function hashMatches(row: DecisionRow, r: RoutineActionRequest): Promise<boolean> {
  const { userId, agentId, taskId, toolRef } = r;
  const envelope = routineActionEnvelope({
    userId,
    agentId,
    taskId,
    toolRef,
    arguments: r.arguments,
  });
  const expected = Buffer.from(await actionHash(envelope));
  return expected.equals(row.action_hash);
}

/** True when the task exists and is not itself a routine run. */
async function attendedTask(c: pg.PoolClient, taskId: string): Promise<boolean> {
  const found = await c.query<{ routine_id: string | null }>(TASK_SQL, [taskId]);
  const row = found.rows[0];
  return row !== undefined && row.routine_id === null;
}

/**
 * First-execution checks: decision age, Action Hash and, for create/resume, an attended task.
 * @throws Refusal for the first check that fails.
 */
async function assertExecutable(
  c: pg.PoolClient,
  r: RoutineActionRequest,
  d: { row: DecisionRow; action: RoutineMutationAction },
): Promise<void> {
  if (!d.row.is_fresh) throw new Refusal(HTTP_FORBIDDEN, DECISION_EXPIRED_TEXT, 'expired');
  if (!(await hashMatches(d.row, r))) {
    throw new Refusal(HTTP_FORBIDDEN, DECISION_INVALID_TEXT, 'hash_mismatch');
  }
  if (ATTENDED_ONLY.has(d.action) && !(await attendedTask(c, r.taskId))) {
    throw new Refusal(HTTP_FORBIDDEN, ROUTINES_UNATTENDED_TEXT, 'routine_run');
  }
}

/**
 * Verify, claim and execute one decision inside the caller's user-context transaction. A
 * decision already claimed returns its stored result without re-checking age or hash.
 */
async function execute(
  c: pg.PoolClient,
  r: RoutineActionRequest,
): Promise<{ result: unknown; replay: boolean; action: RoutineMutationAction }> {
  await c.query(ROLE_SQL);
  // Serialise executions of one decision so a concurrent duplicate waits and then replays.
  await c.query(LOCK_SQL, [`routine_action:${r.decisionId}`]);
  const decision = await loadDecision(c, r);
  const prior = await storedResult(c, r.decisionId);
  if (prior !== undefined) return { ...prior, replay: true, action: decision.action };
  await assertExecutable(c, r, decision);
  const result = await HANDLERS[decision.action](c, r);
  await c.query(INSERT_CLAIM_SQL, [r.decisionId, r.userId, r.agentId, JSON.stringify(result)]);
  return { result, replay: false, action: decision.action };
}

/** Map a thrown error to the response; unexpected errors are logged and hidden. */
function failed(deps: AgentRoutinesDeps, r: RoutineActionRequest, err: unknown): Outcome {
  const ids = { decisionId: r.decisionId, agentId: r.agentId, taskId: r.taskId };
  if (err instanceof Refusal) {
    deps.logger.warn({ event: 'routine_action.refused', ...ids, reason: err.reason }, 'refused');
    return refused(err.status, err.text);
  }
  if (err instanceof RoutineStoreError) {
    deps.logger.info({ event: 'routine_action.store_refused', ...ids, code: err.code }, 'refused');
    return refused(HTTP_UNPROCESSABLE, `${err.code}: ${err.message}`);
  }
  const reason = err instanceof Error ? err.name : typeof err;
  const pgCode = (err as { code?: unknown } | null)?.code;
  deps.logger.warn({ event: 'routine_action.failed', ...ids, reason, pgCode }, 'failed');
  return refused(HTTP_INTERNAL_ERROR, ROUTINES_FAILED_TEXT);
}

/** Run one request; never throws. */
async function run(deps: AgentRoutinesDeps, r: RoutineActionRequest): Promise<Outcome> {
  try {
    const out = await withUserContext(deps.pool, r.userId, (c) => execute(c, r));
    const event = out.replay ? 'routine_action.replayed' : 'routine_action.executed';
    const ids = { decisionId: r.decisionId, agentId: r.agentId, taskId: r.taskId };
    deps.logger.info({ event, ...ids, userId: r.userId, action: out.action }, event);
    return { status: HTTP_OK, body: { ok: true, result: out.result } };
  } catch (err) {
    return failed(deps, r, err);
  }
}

/** Answer a tool error without running anything. */
function sendRefusal(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, refused(status, message).body);
}

/** Route, method and the strict SPIFFE gate: no peer certificate is always refused. */
function admit(req: IncomingMessage, res: ServerResponse, allowed: readonly string[]): boolean {
  const path = (req.url ?? '').split('?')[0];
  if (path !== ROUTINE_ACTIONS_PATH) {
    sendRefusal(res, HTTP_NOT_FOUND, 'not_found: not found');
    return false;
  }
  if (req.method !== 'POST') {
    sendRefusal(res, HTTP_METHOD_NOT_ALLOWED, 'method_not_allowed: method not allowed');
    return false;
  }
  // Not requireHttpCaller: that admits a peerless caller under MAGNET_INSECURE_DEV_AUTH=1.
  const peer = httpPeerSpiffeId(req);
  if (peer === undefined || !allowed.includes(peer)) {
    sendRefusal(res, HTTP_FORBIDDEN, 'caller_not_allowed: caller not allowed');
    return false;
  }
  return true;
}

/** Read and validate the body; answers 413/400 itself and returns undefined on failure. */
async function parseRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<RoutineActionRequest | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendRefusal(res, HTTP_PAYLOAD_TOO_LARGE, 'invalid: request body too large');
    } else {
      sendRefusal(res, HTTP_BAD_REQUEST, 'invalid: malformed JSON body');
    }
    return undefined;
  }
  const parsed = routineActionRequestSchema.safeParse(raw);
  if (!parsed.success) {
    sendRefusal(res, HTTP_BAD_REQUEST, 'invalid: invalid request body');
    return undefined;
  }
  return parsed.data;
}

/**
 * Create the request listener serving POST /v1/routine-actions (agent-worker over mTLS only).
 * @param deps - pool, logger and optional allowed caller SPIFFE IDs.
 * @returns a RequestListener answering a {@link RoutineActionResponse} on every status.
 */
export function createAgentRoutinesHandler(deps: AgentRoutinesDeps): RequestListener {
  const allowed = deps.allowedCallers ?? [spiffeId('agent-worker')];
  return async (req, res) => {
    if (!admit(req, res, allowed)) return;
    const body = await parseRequest(req, res);
    if (body === undefined) return;
    const out = await run(deps, body);
    sendJson(res, out.status, out.body);
  };
}

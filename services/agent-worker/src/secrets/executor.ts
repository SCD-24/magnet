/**
 * Worker-side execution of the `secrets` tool. The Guard only decides (secrets@ on
 * internal:secrets is worker-executed, no dispatch); after an ALLOW the worker asks for a secret
 * or lists secrets here, always scoped to the calling user. The agent never sees a value and never
 * waits for one: a request only stores a pending row for the user to answer in chat.
 */
import { insertSecretRequest, listUserSecrets, withUserContext } from '@magnet/db';
import type { UserSecretRow } from '@magnet/db';
import { CreateSecretRequest } from '@magnet/api-contract/secrets';
import type { ModelBlock } from '@magnet/runtime-contracts';
import type pg from 'pg';

/** Tool ref prefix of the first-party `secrets` tool. */
export const SECRETS_TOOL_PREFIX = 'secrets@';
/** Tool error when the secret store could not be reached or failed; nothing was changed. */
export const SECRETS_FAILED_TEXT =
  'secrets_failed: the secret store is unavailable; nothing was changed, try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown secrets action';
/** The only role the worker may read and create secret requests with; transaction-local. */
export const SECRETS_ROLE_SQL = 'SET LOCAL ROLE agent_worker_secrets';
/** Postgres code of a unique violation: another request took the name or host first. */
const PG_UNIQUE_VIOLATION = '23505';
/**
 * Stand-in for the value in the contract's create-secret check. The value is never asked of the
 * agent; the check only needs one to judge the name, host, scheme, header and username.
 */
const VALUE_PLACEHOLDER = 'x';
/** Longest reason, as the tool schema and the table accept it. */
const REASON_MAX_LENGTH = 500;

/** One secrets tool call, with its scope from trusted step state. */
export interface SecretsCall {
  pool: pg.Pool;
  userId: string;
  /** The calling agent; recorded as the requester. */
  agentId: string;
  /** The calling task; recorded on the request. */
  taskId: string;
  action: string;
  /** Model input, already validated against the action schema. */
  input: Record<string, unknown>;
  logger?: { warn(obj: object, msg: string): void };
}

/** A secrets result (JSON-serialisable) or a tool error text. */
export type SecretsOutcome = { ok: true; result: unknown } | { ok: false; text: string };

/** True for a tool ref of the `secrets` tool. */
export function isSecretsTool(toolRef: string): boolean {
  return toolRef.startsWith(SECRETS_TOOL_PREFIX);
}

const text = (input: Record<string, unknown>, key: string): string | undefined => {
  const v = input[key];
  return typeof v === 'string' ? v : undefined;
};

/** What the agent is told about a secret: never more than its handle, host, scheme and status. */
function view(r: UserSecretRow) {
  return { name: r.name, host: r.host, scheme: r.scheme, status: r.status };
}

/** The tool error for input the contract rejects, or undefined when the request is well formed. */
function requestProblem(input: Record<string, unknown>): string | undefined {
  const { reason, ...fields } = input;
  const parsed = CreateSecretRequest.safeParse({ ...fields, value: VALUE_PLACEHOLDER });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return `invalid: ${issue?.path.join('.') || 'input'}: ${issue?.message ?? 'not accepted'}`;
  }
  if (typeof reason !== 'string' || reason === '') return 'invalid: reason is required';
  return reason.length > REASON_MAX_LENGTH ? 'invalid: reason is too long' : undefined;
}

/** The text that tells the agent where its request for `row` stands. */
function standing(row: UserSecretRow, isNew: boolean): string {
  if (row.status === 'revoked') {
    return `The name ${row.name} is taken by a revoked secret and cannot be reused; request another name.`;
  }
  if (row.status === 'set') {
    return `The secret is already set, so you can use it now. Requests to ${row.host} from your computer carry it automatically. You never handle the value or a handle.`;
  }
  const lead = isNew ? 'The user will be asked in chat.' : 'The user has already been asked.';
  return `${lead} You will never be shown the value. Requests to ${row.host} from your computer will carry the secret automatically once it is set. You never handle the value or a handle. Do not wait for it.`;
}

/** Insert the pending row for a validated request, recording the calling agent and task. */
function insertPending(c: pg.PoolClient, call: SecretsCall): Promise<UserSecretRow> {
  const { input } = call;
  return insertSecretRequest(c, {
    ...{ userId: call.userId, name: text(input, 'name') ?? '', host: text(input, 'host') ?? '' },
    ...{
      scheme: input['scheme'] as UserSecretRow['scheme'],
      reason: text(input, 'reason') ?? null,
    },
    ...{ header: text(input, 'header') ?? null, username: text(input, 'username') ?? null },
    ...{ requestedByAgent: call.agentId, taskId: call.taskId },
  });
}

async function request(c: pg.PoolClient, call: SecretsCall): Promise<SecretsOutcome> {
  const problem = requestProblem(call.input);
  if (problem !== undefined) return { ok: false, text: problem };
  const rows = await listUserSecrets(c, call.userId);
  const existing = rows.find((r) => r.name === call.input['name']);
  if (existing)
    return { ok: true, result: { ...view(existing), message: standing(existing, false) } };
  const taken = rows.find((r) => r.host === call.input['host'] && r.status !== 'revoked');
  if (taken) {
    const message = `conflict: ${taken.host} already has the active secret ${taken.name}; use it, or ask the user to revoke it first`;
    return { ok: false, text: message };
  }
  const row = await insertPending(c, call);
  return { ok: true, result: { ...view(row), message: standing(row, true) } };
}

async function list(c: pg.PoolClient, call: SecretsCall): Promise<SecretsOutcome> {
  const rows = await listUserSecrets(c, call.userId);
  return { ok: true, result: { secrets: rows.map(view) } };
}

const HANDLERS: Record<string, (c: pg.PoolClient, call: SecretsCall) => Promise<SecretsOutcome>> = {
  request,
  list,
};

/** A unique violation means another request won the name or host; anything else is hidden. */
function failed(call: SecretsCall, err: unknown): SecretsOutcome {
  const pgCode = (err as { code?: unknown } | null)?.code;
  if (pgCode === PG_UNIQUE_VIOLATION) {
    return { ok: false, text: 'conflict: that name or host already has a secret; call list' };
  }
  const reason = err instanceof Error ? err.name : typeof err;
  call.logger?.warn(
    { action: call.action, agentId: call.agentId, reason, pgCode },
    'secrets.failed',
  );
  return { ok: false, text: SECRETS_FAILED_TEXT };
}

/**
 * Run one ALLOWed secrets action as `agent_worker_secrets` in the user's row-level-security
 * context. Never waits for a value and never throws: a database error comes back as a tool error.
 * @param call - action, model input and the trusted scope.
 * @returns the secret's name, host, scheme, status and what to tell the agent (`request`), the
 *   metadata of every secret (`list`), or a tool error text.
 */
export async function executeSecrets(call: SecretsCall): Promise<SecretsOutcome> {
  const handler = HANDLERS[call.action];
  if (handler === undefined) return { ok: false, text: UNKNOWN_ACTION_TEXT };
  try {
    return await withUserContext(call.pool, call.userId, async (c) => {
      await c.query(SECRETS_ROLE_SQL);
      return handler(c, call);
    });
  } catch (err) {
    return failed(call, err);
  }
}

/** The scope a secrets tool use needs from the step. */
export interface SecretsStep {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId: string;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

/**
 * Run an ALLOWed secrets tool use and shape its tool result. The result holds only metadata the
 * agent supplied or the user's store holds, never a value, so it is not wrapped as untrusted.
 * @param step - pool, user, agent, task and logger of the step.
 * @param use - the tool use id, its validated input and the tool's action.
 * @returns a tool_result block: the result as JSON, or an error.
 */
export async function runSecretsCall(
  step: SecretsStep,
  use: { toolUseId: string; input: unknown; action: string },
): Promise<{ result: Extract<ModelBlock, { type: 'tool_result' }> }> {
  const { pool, userId, agentId, taskId, logger } = step;
  const input = typeof use.input === 'object' && use.input !== null ? use.input : {};
  const res = await executeSecrets({
    ...{ pool, userId, agentId, taskId, action: use.action },
    input: input as Record<string, unknown>,
    ...(logger === undefined ? {} : { logger }),
  });
  const block = { type: 'tool_result' as const, toolUseId: use.toolUseId };
  if (!res.ok) return { result: { ...block, content: res.text, isError: true } };
  return { result: { ...block, content: JSON.stringify(res.result), isError: false } };
}

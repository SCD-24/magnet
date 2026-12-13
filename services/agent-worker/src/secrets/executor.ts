/**
 * Worker-side execution of the `secrets` tool. The Guard only decides (request and list on
 * internal:secrets are worker-executed, no dispatch); after an ALLOW the worker asks for a secret
 * or lists secrets here, always scoped to the calling user. `send` is not run here: the Guard
 * dispatches it to connector-runner like any connector tool, so the value never reaches the worker. The agent never sees a value and never
 * waits for one: a request only stores a pending row for the user to answer in chat.
 */
import {
  agentSecretsAttachable,
  insertSecretRequest,
  listActiveHostSecrets,
  listUserSecrets,
  withUserContext,
} from '@magnet/db';
import type { UserSecretRow } from '@magnet/db';
import { CreateSecretRequest, SECRET_MIN_SECRET_VALUE_LENGTH } from '@magnet/api-contract/secrets';
import type { SecretInjection } from '@magnet/api-contract/secrets';
import {
  normalizePrefix,
  routeEligible,
  routingConflict,
  SECRET_MAX_PATH_PREFIXES,
  SECRETS_SEND_TOOL_REF,
} from '@magnet/api-contract';
import type { RoutingFields } from '@magnet/api-contract';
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
 * Stand-in for each value in the contract's create-secret check, long enough for a secret entry of
 * a `headers` secret. A value is never asked of the agent; the check only needs one to judge the
 * other fields.
 */
const VALUE_PLACEHOLDER = 'x'.repeat(SECRET_MIN_SECRET_VALUE_LENGTH);
/** Constraint name the database trigger sets when two secrets of one host overlap. */
const ROUTE_CONFLICT_CONSTRAINT = 'user_secret_route_conflict';
/** Longest reason, as the tool schema and the table accept it. */
const REASON_MAX_LENGTH = 500;
/** `list` reason for a secret ticked for the agent that its shared computer withholds (#24). */
const WITHHELD_REASON = 'withheld_shared_computer';
const NEEDS_WINDOW_REASON = 'needs_window';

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

/**
 * True for a tool ref of the `secrets` tool that the worker executes: every action but `send`,
 * which the Guard dispatches to connector-runner (it must never run in the worker).
 */
export function isSecretsTool(toolRef: string): boolean {
  return toolRef.startsWith(SECRETS_TOOL_PREFIX) && toolRef !== SECRETS_SEND_TOOL_REF;
}

const text = (input: Record<string, unknown>, key: string): string | undefined => {
  const v = input[key];
  return typeof v === 'string' ? v : undefined;
};

/**
 * What the agent is told about a secret: never more than its handle, host, scheme and status, and
 * for `headers` each header's name and secret flag.
 */
function view(r: UserSecretRow) {
  const base = { name: r.name, host: r.host, scheme: r.scheme, status: r.status };
  if (r.scheme !== 'headers') return base;
  return { ...base, injections: r.injections.map(({ name, secret }) => ({ name, secret })) };
}

/**
 * Why `list` says `usable_by_you: false`:
 * - `secret_revoked`: the secret is revoked; the proxy never injects it.
 * - `secret_not_set`: the user has not entered the value yet.
 * - `secret_not_attached_to_you` (the Guard's `REASON_NOT_ATTACHED`, one code for the condition everywhere): the secret is attached to other agents and this agent is not ticked.
 * - `withheld_shared_computer` (#24, #45): the agent is ticked, but its computer is the
 *   shared one and an agent there has root, or root was used there. The proxy then attaches no
 *   agent-scoped secret to requests from that computer (`root_shared_vm` in its decision log).
 *   `secrets` `send` runs outside the computer and may still carry it, except for a sub-agent and
 *   for an `ask_each_time` secret the user has not approved for that call, so the hint says "may". The code is the one
 *   the settings page gives the same state (`withheld_shared_computer`, `secretWhere.ts`).
 *
 * - `needs_window` (#45): the secret is set and the agent may use it, but the user chose "ask me each
 *   time" (`ask_each_time`). The proxy attaches no such secret without an open window; the Guard
 *   opens one only for a command (`exec` with `with_secret`) the user has just approved, and a
 *   `send` of it is dispatched only once approved too (W5). A run nobody attends is refused. The
 *   code stays `needs_window`, so the user's answer is still needed before each use. It comes after `withheld_shared_computer`,
 *   the order of `sharedState` (`secrets-where.ts`) and of the proxy's `withheld_reason`.
 *
 * TODO(#45 P10, reserved, NOT emitted yet): `no_agents_ticked` (needs the P10 explicit "no agents"
 * encoding).
 */
export type SecretUnusableReason =
  | 'secret_revoked'
  | 'secret_not_set'
  | 'secret_not_attached_to_you'
  | typeof WITHHELD_REASON
  | typeof NEEDS_WINDOW_REASON;

/** What the agent is told next when a ticked secret is withheld on its computer. */
const WITHHELD_HINT =
  'Requests from your computer do not carry this secret while root is on, or was used, on the shared computer. Ask the user to give you your own computer: then it works again and stays limited to you. The secrets send action may still call its host with it, because that request is made outside your computer, but it is refused for a sub-agent, and a secret that asks each time needs the user to approve each call.';

/** What the agent is told next when a secret asks the user each time. */
const NEEDS_WINDOW_HINT =
  'This secret asks the user each time: each use is a card the user approves. Unattended runs are refused.';

/** Whether `r` is set and passes the agent gate by being ticked for `agentId` (not by being open to all). */
function tickedFor(r: UserSecretRow, agentId: string): boolean {
  return r.status === 'set' && r.agent_ids.includes(agentId);
}

/**
 * The reason `r` is not usable by `agentId`, or undefined when the secret rows alone know of none.
 * `attachable` is whether the proxy attaches ticked secrets on the agent's computer: it only
 * matters for a secret ticked for the agent, because an all-agents secret is attached anywhere.
 */
function unusableReason(
  r: UserSecretRow,
  agentId: string,
  attachable: boolean,
): SecretUnusableReason | undefined {
  if (r.status === 'revoked') return 'secret_revoked';
  if (r.status !== 'set') return 'secret_not_set';
  // The proxy's agent gate (`eligible` in route_select.rs), shared with the TS selector.
  if (!routeEligible(r.agent_ids, agentId)) return 'secret_not_attached_to_you';
  if (tickedFor(r, agentId) && !attachable) return WITHHELD_REASON;
  return r.ask_each_time ? NEEDS_WINDOW_REASON : undefined;
}

/** The hint that goes with `reason`, if it has one. */
function hintFor(reason: SecretUnusableReason): { hint?: string } {
  if (reason === WITHHELD_REASON) return { hint: WITHHELD_HINT };
  return reason === NEEDS_WINDOW_REASON ? { hint: NEEDS_WINDOW_HINT } : {};
}

/**
 * `view` plus where the secret applies, for `list`. `usable_by_you` is true only when the secret
 * is set and the proxy would attach it for the agent; otherwise `reason` says why.
 */
function listView(r: UserSecretRow, agentId: string, attachable: boolean) {
  const reason = unusableReason(r, agentId, attachable);
  const base = { ...view(r), path_prefixes: r.path_prefixes };
  if (reason === undefined) return { ...base, usable_by_you: true };
  const hint = hintFor(reason);
  return { ...base, usable_by_you: false, reason, ...hint };
}

/** Tool error for a request whose route overlaps secret `name`; `what` says where. Never a value. */
function conflictText(host: string, name: string, what: string): string {
  return `conflict: ${host} already has the secret ${name} for ${what}; use it, request a different path prefix, or ask the user to revoke it first`;
}

/** The routes both secrets claim: shared prefixes, or the host default. */
function clash(a: RoutingFields, b: RoutingFields): string {
  const shared = a.pathPrefixes.filter((p) => b.pathPrefixes.includes(p));
  const bothDefault = (f: RoutingFields) => f.pathPrefixes.length === 0 || f.unscopedDefault;
  if (shared.length > 0) return `the prefix ${shared.join(', ')}`;
  return bothDefault(a) && bothDefault(b) ? 'the host default' : 'an overlapping route';
}

const routing = (r: UserSecretRow): RoutingFields => ({
  ...{ pathPrefixes: r.path_prefixes, agentIds: r.agent_ids },
  unscopedDefault: r.unscoped_default,
});

/** The placeholder value fields the contract expects for the input's scheme. */
function placeholders(input: Record<string, unknown>): { value?: string; values?: string[] } {
  if (input['scheme'] !== 'headers') return { value: VALUE_PLACEHOLDER };
  const list = input['injections'];
  // Without a list there is nothing to match: the contract then names the missing injections.
  return Array.isArray(list) ? { values: list.map(() => VALUE_PLACEHOLDER) } : {};
}

/**
 * The tool error for input the contract rejects; otherwise the request's injections as the
 * contract reads them (only a `headers` request has any).
 */
function checkRequest(
  input: Record<string, unknown>,
): { problem: string } | { injections: SecretInjection[] | undefined } {
  const { reason, ...fields } = input;
  delete fields['path_prefixes'];
  delete fields['only_this_agent'];
  const parsed = CreateSecretRequest.safeParse({ ...fields, ...placeholders(input) });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.') || 'input';
    return { problem: `invalid: ${where}: ${issue?.message ?? 'not accepted'}` };
  }
  if (typeof reason !== 'string' || reason === '') {
    return { problem: 'invalid: reason is required' };
  }
  if (reason.length > REASON_MAX_LENGTH) return { problem: 'invalid: reason is too long' };
  return { injections: parsed.data.injections };
}

/** The canonical, de-duplicated prefixes of a request, or the tool error for a bad one. */
function prefixesOf(input: Record<string, unknown>): { prefixes: string[] } | { error: string } {
  const raw = input['path_prefixes'] ?? [];
  const host = text(input, 'host') ?? '';
  const limit = `at most ${SECRET_MAX_PATH_PREFIXES} prefixes, each starting with / and made of whole path segments of A-Z a-z 0-9 . _ ~ -, for example /repos/owner/repo`;
  if (!Array.isArray(raw) || raw.length > SECRET_MAX_PATH_PREFIXES) {
    return { error: `invalid: path_prefixes: allowed is ${limit}` };
  }
  const out = new Set<string>();
  for (const p of raw) {
    const n =
      typeof p === 'string'
        ? normalizePrefix(p, host)
        : { ok: false as const, reason: 'must be a string' };
    if (!n.ok) return { error: `invalid: path_prefixes: ${n.reason}; allowed is ${limit}` };
    out.add(n.prefix);
  }
  return { prefixes: [...out] };
}

/** What a set secret means for the agent: usable at once, or only on the user's approval each time. */
function setStanding(row: UserSecretRow): string {
  if (row.ask_each_time) {
    return `The secret is already set, but the user chose to be asked each time, so it is not ready to use on its own. Each use (secrets send, or exec with with_secret) raises a card the user approves for that one call; in unattended runs (routines) it is refused. You never handle the value or a handle.`;
  }
  return `The secret is already set, so you can use it now. Requests to ${row.host} from your computer carry it automatically. You never handle the value or a handle.`;
}

/** The text that tells the agent where its request for `row` stands. */
function standing(row: UserSecretRow, isNew: boolean): string {
  if (row.status === 'revoked') {
    return `The name ${row.name} is taken by a revoked secret and cannot be reused; request another name.`;
  }
  if (row.status === 'set') {
    return setStanding(row);
  }
  const lead = isNew ? 'The user will be asked in chat.' : 'The user has already been asked.';
  return `${lead} You will never be shown the value. Requests to ${row.host} from your computer will carry the secret automatically once it is set. You never handle the value or a handle. Do not wait for it.`;
}

/** Insert the pending row for a validated request, recording the calling agent and task. */
function insertPending(
  c: pg.PoolClient,
  call: SecretsCall,
  route: { pathPrefixes: string[]; agentIds: string[]; injections?: SecretInjection[] },
): Promise<UserSecretRow> {
  const { input } = call;
  return insertSecretRequest(c, {
    ...{ userId: call.userId, name: text(input, 'name') ?? '', host: text(input, 'host') ?? '' },
    ...{
      scheme: input['scheme'] as UserSecretRow['scheme'],
      reason: text(input, 'reason') ?? null,
    },
    ...{ header: text(input, 'header') ?? null, username: text(input, 'username') ?? null },
    ...{ requestedByAgent: call.agentId, taskId: call.taskId, ...route },
  });
}

/** The refusal naming the active secret on the host whose route the new request would overlap. */
async function routeConflict(
  c: pg.PoolClient,
  call: SecretsCall,
  mine: RoutingFields,
): Promise<string | undefined> {
  const host = text(call.input, 'host') ?? '';
  const active = await listActiveHostSecrets(c, { userId: call.userId, host });
  const taken = active.find((r) => routingConflict(routing(r), mine));
  return taken && conflictText(host, taken.name, clash(routing(taken), mine));
}

async function request(c: pg.PoolClient, call: SecretsCall): Promise<SecretsOutcome> {
  const checked = checkRequest(call.input);
  if ('problem' in checked) return { ok: false, text: checked.problem };
  const parsed = prefixesOf(call.input);
  if ('error' in parsed) return { ok: false, text: parsed.error };
  const rows = await listUserSecrets(c, call.userId);
  const existing = rows.find((r) => r.name === call.input['name']);
  if (existing)
    return { ok: true, result: { ...view(existing), message: standing(existing, false) } };
  const agentIds = call.input['only_this_agent'] === true ? [call.agentId] : [];
  const route = { pathPrefixes: parsed.prefixes, agentIds };
  const refused = await routeConflict(c, call, { ...route, unscopedDefault: false });
  if (refused !== undefined) return { ok: false, text: refused };
  const { injections } = checked;
  const row = await insertPending(c, call, { ...route, ...(injections && { injections }) });
  return { ok: true, result: { ...view(row), message: standing(row, true) } };
}

async function list(c: pg.PoolClient, call: SecretsCall): Promise<SecretsOutcome> {
  const rows = await listUserSecrets(c, call.userId);
  // Asked only when a ticked secret needs the answer. A read that fails fails the call: it is
  // never taken as "attached", which would bring back the silent no-credential request of #24.
  const needsPlacement = rows.some((r) => tickedFor(r, call.agentId));
  const attachable = needsPlacement ? await agentSecretsAttachable(c, call.agentId) : true;
  return { ok: true, result: { secrets: rows.map((r) => listView(r, call.agentId, attachable)) } };
}

const HANDLERS: Record<string, (c: pg.PoolClient, call: SecretsCall) => Promise<SecretsOutcome>> = {
  request,
  list,
};

/** A unique violation means another request won the name or host; anything else is hidden. */
function failed(call: SecretsCall, err: unknown): SecretsOutcome {
  const e = err as { code?: unknown; constraint?: unknown; detail?: unknown } | null;
  const pgCode = e?.code;
  if (pgCode === PG_UNIQUE_VIOLATION && e?.constraint === ROUTE_CONFLICT_CONSTRAINT) {
    const name = typeof e.detail === 'string' ? e.detail : 'another secret';
    return {
      ok: false,
      text: conflictText(text(call.input, 'host') ?? 'the host', name, 'an overlapping route'),
    };
  }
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

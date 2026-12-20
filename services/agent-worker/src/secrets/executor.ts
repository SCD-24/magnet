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

export const SECRETS_TOOL_PREFIX = 'secrets@';
export const SECRETS_FAILED_TEXT =
  'secrets_failed: the secret store is unavailable; nothing was changed, try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown secrets action';
export const SECRETS_ROLE_SQL = 'SET LOCAL ROLE agent_worker_secrets';
const PG_UNIQUE_VIOLATION = '23505';
const VALUE_PLACEHOLDER = 'x'.repeat(SECRET_MIN_SECRET_VALUE_LENGTH);
const ROUTE_CONFLICT_CONSTRAINT = 'user_secret_route_conflict';
const REASON_MAX_LENGTH = 500;
const NEEDS_WINDOW_REASON = 'needs_window';

export interface SecretsCall {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId: string;
  action: string;
  input: Record<string, unknown>;
  logger?: { warn(obj: object, msg: string): void };
}

export type SecretsOutcome = { ok: true; result: unknown } | { ok: false; text: string };

export function isSecretsTool(toolRef: string): boolean {
  return toolRef.startsWith(SECRETS_TOOL_PREFIX) && toolRef !== SECRETS_SEND_TOOL_REF;
}

const text = (input: Record<string, unknown>, key: string): string | undefined => {
  const v = input[key];
  return typeof v === 'string' ? v : undefined;
};

function view(r: UserSecretRow) {
  const base = { name: r.name, host: r.host, scheme: r.scheme, status: r.status };
  if (r.scheme !== 'headers') return base;
  return { ...base, injections: r.injections.map(({ name, secret }) => ({ name, secret })) };
}

export type SecretUnusableReason =
  'secret_revoked' | 'secret_not_set' | 'secret_not_attached_to_you' | typeof NEEDS_WINDOW_REASON;

const SHARED_WINDOW_HINT =
  'On the shared computer this secret works only for a command run with `with_secret`, or through `send`. The window ends with the command, at 10 minutes at most.';

const NEEDS_WINDOW_HINT =
  'This secret asks the user each time: each use is a card the user approves. Unattended runs are refused.';

function tickedFor(r: UserSecretRow, agentId: string): boolean {
  return r.status === 'set' && r.agent_ids.includes(agentId);
}

function unusableReason(
  r: UserSecretRow,
  agentId: string,
  attachable: boolean,
): SecretUnusableReason | undefined {
  if (r.status === 'revoked') return 'secret_revoked';
  if (r.status !== 'set') return 'secret_not_set';
  if (!routeEligible(r.agent_ids, agentId)) return 'secret_not_attached_to_you';
  if (r.ask_each_time || (tickedFor(r, agentId) && !attachable)) return NEEDS_WINDOW_REASON;
  return undefined;
}

function hintFor(reason: SecretUnusableReason, r: UserSecretRow): { hint?: string } {
  if (reason !== NEEDS_WINDOW_REASON) return {};
  return { hint: r.ask_each_time ? NEEDS_WINDOW_HINT : SHARED_WINDOW_HINT };
}

function listView(r: UserSecretRow, agentId: string, attachable: boolean) {
  const reason = unusableReason(r, agentId, attachable);
  const base = { ...view(r), path_prefixes: r.path_prefixes };
  if (reason === undefined) return { ...base, usable_by_you: true };
  const hint = hintFor(reason, r);
  return { ...base, usable_by_you: false, reason, ...hint };
}

function conflictText(host: string, name: string, what: string): string {
  return `conflict: ${host} already has the secret ${name} for ${what}; use it, request a different path prefix, or ask the user to revoke it first`;
}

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

function placeholders(input: Record<string, unknown>): { value?: string; values?: string[] } {
  if (input['scheme'] !== 'headers') return { value: VALUE_PLACEHOLDER };
  const list = input['injections'];
  return Array.isArray(list) ? { values: list.map(() => VALUE_PLACEHOLDER) } : {};
}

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

function setStanding(row: UserSecretRow): string {
  if (row.ask_each_time) {
    return `The secret is already set, but the user chose to be asked each time, so it is not ready to use on its own. Each use (secrets send, or exec with with_secret) raises a card the user approves for that one call; in unattended runs (routines) it is refused. You never handle the value or a handle.`;
  }
  return `The secret is already set, so you can use it now. Requests to ${row.host} from your computer carry it automatically. You never handle the value or a handle.`;
}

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
  const agentIds = [call.agentId];
  const route = { pathPrefixes: parsed.prefixes, agentIds };
  const refused = await routeConflict(c, call, { ...route, unscopedDefault: false });
  if (refused !== undefined) return { ok: false, text: refused };
  const { injections } = checked;
  const row = await insertPending(c, call, { ...route, ...(injections && { injections }) });
  return { ok: true, result: { ...view(row), message: standing(row, true) } };
}

async function list(c: pg.PoolClient, call: SecretsCall): Promise<SecretsOutcome> {
  const rows = await listUserSecrets(c, call.userId);
  const needsPlacement = rows.some((r) => tickedFor(r, call.agentId));
  const attachable = needsPlacement ? await agentSecretsAttachable(c, call.agentId) : true;
  return { ok: true, result: { secrets: rows.map((r) => listView(r, call.agentId, attachable)) } };
}

const HANDLERS: Record<string, (c: pg.PoolClient, call: SecretsCall) => Promise<SecretsOutcome>> = {
  request,
  list,
};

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

export interface SecretsStep {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId: string;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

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

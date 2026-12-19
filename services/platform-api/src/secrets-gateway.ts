/**
 * The secret routes' fixed answers and their calls to the model gateway's UserSecrets. No value
 * and no gateway error text leaves this module except as the gateway request or its public values.
 */
import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { SetSecretValueRequest } from '@magnet/api-contract/secrets';
import type { UserSecretRow } from '@magnet/db';
import type { HostRoute, UserSecrets } from '@magnet/guard-proto';
import { sendError } from '@magnet/service-kit';

const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;

/**
 * Longest a gateway write (PutSecret, DeleteSecret, PutHostRoutes) may take. Each is made inside
 * the transaction that holds the secret's row lock and the host's advisory lock, so a hung gateway
 * must not hold them indefinitely: a missed deadline throws, the transaction rolls back and the
 * locks go. The gateway's own Vault calls are cut at 5 s each (`VAULT_TIMEOUT_MS`).
 */
export const SECRET_WRITE_TIMEOUT_MS = 10_000;

/** Longest a PutHostRoutes call may take; see {@link SECRET_WRITE_TIMEOUT_MS}. */
export const PUT_HOST_ROUTES_TIMEOUT_MS = SECRET_WRITE_TIMEOUT_MS;

/** What a gateway write for one host carries: its routes after the write and the write generation. */
export interface HostWrite {
  routes: HostRoute[];
  generation: bigint;
}

/** Fixed answers. No message ever carries a gateway or database error text. */
const REFUSALS = {
  conflict: [HTTP_CONFLICT, 'secret_conflict', 'a secret with this name or host exists'],
  revoked: [HTTP_CONFLICT, 'secret_revoked', 'the secret is revoked'],
  not_revoked: [HTTP_CONFLICT, 'secret_not_revoked', 'the secret is not revoked'],
  invalid: [HTTP_BAD_REQUEST, 'invalid_body', 'the secret store refused the secret'],
  wrong_value: [HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: value'],
  wrong_values: [HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: values'],
  unavailable: [HTTP_UNAVAILABLE, 'secrets_unavailable', 'secret store unavailable'],
  // Distinct from `unavailable`: the call may have reached Vault, so a retry is safe (every write
  // is idempotent) but the outcome of this attempt is unknown.
  timeout: [HTTP_UNAVAILABLE, 'secrets_timeout', 'secret store timed out'],
  upstream: [HTTP_BAD_GATEWAY, 'bad_gateway', 'secret store error'],
  // #198: "ask me each time" and "allow routines and unattended runs" never both hold.
  unattended_exclusive: [
    HTTP_CONFLICT,
    'unattended_exclusive',
    'allowUnattended and askEachTime cannot both be on',
  ],
  step_up_required: [HTTP_FORBIDDEN, 'step_up_required', 'step-up required'],
  unknown: [HTTP_NOT_FOUND, 'unknown_secret', 'unknown secret'],
  not_configured: [HTTP_UNAVAILABLE, 'unavailable', 'secret store not configured'],
} as const;
/** Key of one of the fixed answers. */
export type Refusal = keyof typeof REFUSALS;

/** A gateway call that failed, reduced to the fixed answer for it: the error text is dropped. */
export class GatewayFailure extends Error {
  constructor(
    readonly refusal: Refusal,
    /** True when the gateway definitely rejected the write without mutating Vault. */
    readonly outcomeKnown = false,
  ) {
    super(refusal);
  }
}

/**
 * Send a fixed answer.
 * @param res - response.
 * @param why - which answer.
 */
export function refuse(res: ServerResponse, why: Refusal): void {
  const [status, code, message] = REFUSALS[why];
  sendError(res, status, code, message);
}

/** The gRPC error code carried by `err`, when it is a ConnectError. */
function connectCode(err: unknown): Code | undefined {
  return err instanceof ConnectError ? err.code : undefined;
}

/** True when the gateway refused the write before mutating Vault (`AlreadyExists`, `InvalidArgument`, `Aborted`). */
function isKnownOutcome(code: Code | undefined): boolean {
  return code === Code.AlreadyExists || code === Code.InvalidArgument || code === Code.Aborted;
}

/** The fixed answer for a failed gateway call. */
function gatewayRefusal(code: Code | undefined): Refusal {
  if (code === Code.AlreadyExists) return 'conflict';
  if (code === Code.InvalidArgument) return 'invalid';
  if (code === Code.DeadlineExceeded) return 'timeout';
  if (code === Code.Unavailable) return 'unavailable';
  return 'upstream';
}

/**
 * Run a gateway call; whatever it throws becomes a {@link GatewayFailure} without the text.
 * @param call - the call.
 */
export async function viaGateway(call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (err) {
    const code = connectCode(err);
    throw new GatewayFailure(gatewayRefusal(code), isKnownOutcome(code));
  }
}

/**
 * The answer for a value body that does not fit the stored secret: a `headers` secret takes one
 * value per stored header, every other scheme takes `value`.
 * @param row - the stored secret.
 * @param body - the validated body, holding exactly one of `value` and `values`.
 * @returns the refusal naming the bad field, or undefined when the body fits.
 */
export function misfit(row: UserSecretRow, body: SetSecretValueRequest): Refusal | undefined {
  if (row.scheme !== 'headers') return body.values === undefined ? undefined : 'wrong_values';
  if (body.values === undefined) return 'wrong_value';
  return body.values.length === row.injections.length ? undefined : 'wrong_values';
}

/** What carries the value(s): the stored headers zipped in order with `values`, or `value`. */
function payload(row: UserSecretRow, given: SetSecretValueRequest) {
  if (row.scheme !== 'headers') return { value: given.value ?? '' };
  const injections = row.injections.map(({ name, secret }, i) => ({
    ...{ location: 'header', name, secret },
    value: given.values?.[i] ?? '',
  }));
  return { value: '', injections };
}

/**
 * Store a row's secret in Vault through the gateway with the row's own metadata. The call has a
 * deadline ({@link SECRET_WRITE_TIMEOUT_MS}); a missed one is a `timeout` {@link GatewayFailure}.
 * @param grpc - UserSecrets client.
 * @param row - the secret; `given` must fit it ({@link misfit}).
 * @param given - the value, or the values of a `headers` secret.
 * @param write - the routes of the row's host after this write, and the host's write generation
 *   ({@link hostGeneration}): the gateway refuses a write older than its stored host index.
 * @param timeoutMs - the deadline ({@link SECRET_WRITE_TIMEOUT_MS}); tests shorten it.
 */
export function putSecret(
  grpc: Client<typeof UserSecrets>,
  row: UserSecretRow,
  given: SetSecretValueRequest,
  write: HostWrite,
  timeoutMs = SECRET_WRITE_TIMEOUT_MS,
): Promise<void> {
  const { name, host, scheme } = row;
  const header = row.header ?? '';
  const username = row.username ?? '';
  const meta = { ...{ userId: row.user_id, name, host, scheme }, header, username };
  const request = { ...meta, ...payload(row, given), ...write };
  return viaGateway(() => grpc.putSecret(request, { timeoutMs }));
}

/**
 * Remove a row's secret from Vault through the gateway, which also rewrites the host's routes. The
 * call has a deadline ({@link SECRET_WRITE_TIMEOUT_MS}); a missed one is a `timeout`
 * {@link GatewayFailure} and the caller's transaction rolls back.
 * @param grpc - UserSecrets client.
 * @param at - the user and the secret's name.
 * @param write - the routes of the secret's host that remain, and the host's write generation
 *   ({@link hostGeneration}).
 * @param timeoutMs - the deadline; tests shorten it.
 */
export function deleteSecret(
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; name: string },
  write: HostWrite,
  timeoutMs = SECRET_WRITE_TIMEOUT_MS,
): Promise<void> {
  return viaGateway(() => grpc.deleteSecret({ ...at, ...write }, { timeoutMs }));
}

/**
 * Send a host's full route list to the gateway, which rewrites the host index in Vault. The call
 * has a deadline ({@link PUT_HOST_ROUTES_TIMEOUT_MS}); a missed one is a `timeout` {@link GatewayFailure}
 * (503 `secrets_timeout`), and the caller's transaction rolls back.
 * @param grpc - UserSecrets client.
 * @param at - the user and the host.
 * @param write - every live route of the host, and the host's write generation
 *   ({@link hostGeneration}).
 * @param timeoutMs - the deadline; tests shorten it.
 */
export function putHostRoutes(
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; host: string },
  write: HostWrite,
  timeoutMs = PUT_HOST_ROUTES_TIMEOUT_MS,
): Promise<void> {
  return viaGateway(() => grpc.putHostRoutes({ ...at, ...write }, { timeoutMs }));
}

/**
 * The non-secret values the gateway holds for a secret.
 * @param grpc - UserSecrets client.
 * @param row - the caller's secret.
 * @returns the names and values, or 'unknown' when the gateway has no record of the secret.
 * @throws {@link GatewayFailure} for any other gateway error.
 */
export async function publicValues(
  grpc: Client<typeof UserSecrets>,
  row: UserSecretRow,
): Promise<{ name: string; value: string }[] | 'unknown'> {
  try {
    const found = await grpc.getPublicValues({ userId: row.user_id, name: row.name });
    return found.values.map(({ name, value }) => ({ name, value }));
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return 'unknown';
    const code = connectCode(err);
    throw new GatewayFailure(gatewayRefusal(code), isKnownOutcome(code));
  }
}

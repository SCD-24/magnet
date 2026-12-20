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

export const SECRET_WRITE_TIMEOUT_MS = 10_000;

export const PUT_HOST_ROUTES_TIMEOUT_MS = SECRET_WRITE_TIMEOUT_MS;

export interface HostWrite {
  routes: HostRoute[];
  generation: bigint;
}

const REFUSALS = {
  conflict: [HTTP_CONFLICT, 'secret_conflict', 'a secret with this name or host exists'],
  revoked: [HTTP_CONFLICT, 'secret_revoked', 'the secret is revoked'],
  not_revoked: [HTTP_CONFLICT, 'secret_not_revoked', 'the secret is not revoked'],
  invalid: [HTTP_BAD_REQUEST, 'invalid_body', 'the secret store refused the secret'],
  wrong_value: [HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: value'],
  wrong_values: [HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: values'],
  unavailable: [HTTP_UNAVAILABLE, 'secrets_unavailable', 'secret store unavailable'],
  timeout: [HTTP_UNAVAILABLE, 'secrets_timeout', 'secret store timed out'],
  upstream: [HTTP_BAD_GATEWAY, 'bad_gateway', 'secret store error'],
  unattended_exclusive: [
    HTTP_CONFLICT,
    'unattended_exclusive',
    'allowUnattended and askEachTime cannot both be on',
  ],
  step_up_required: [HTTP_FORBIDDEN, 'step_up_required', 'step-up required'],
  unknown: [HTTP_NOT_FOUND, 'unknown_secret', 'unknown secret'],
  not_configured: [HTTP_UNAVAILABLE, 'unavailable', 'secret store not configured'],
} as const;
export type Refusal = keyof typeof REFUSALS;

export class GatewayFailure extends Error {
  constructor(
    readonly refusal: Refusal,
    readonly outcomeKnown = false,
  ) {
    super(refusal);
  }
}

export function refuse(res: ServerResponse, why: Refusal): void {
  const [status, code, message] = REFUSALS[why];
  sendError(res, status, code, message);
}

function connectCode(err: unknown): Code | undefined {
  return err instanceof ConnectError ? err.code : undefined;
}

function isKnownOutcome(code: Code | undefined): boolean {
  return code === Code.AlreadyExists || code === Code.InvalidArgument || code === Code.Aborted;
}

function gatewayRefusal(code: Code | undefined): Refusal {
  if (code === Code.AlreadyExists) return 'conflict';
  if (code === Code.InvalidArgument) return 'invalid';
  if (code === Code.DeadlineExceeded) return 'timeout';
  if (code === Code.Unavailable) return 'unavailable';
  return 'upstream';
}

export async function viaGateway(call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (err) {
    const code = connectCode(err);
    throw new GatewayFailure(gatewayRefusal(code), isKnownOutcome(code));
  }
}

export function misfit(row: UserSecretRow, body: SetSecretValueRequest): Refusal | undefined {
  if (row.scheme !== 'headers') return body.values === undefined ? undefined : 'wrong_values';
  if (body.values === undefined) return 'wrong_value';
  return body.values.length === row.injections.length ? undefined : 'wrong_values';
}

function payload(row: UserSecretRow, given: SetSecretValueRequest) {
  if (row.scheme !== 'headers') return { value: given.value ?? '' };
  const injections = row.injections.map(({ name, secret }, i) => ({
    ...{ location: 'header', name, secret },
    value: given.values?.[i] ?? '',
  }));
  return { value: '', injections };
}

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

export function deleteSecret(
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; name: string },
  write: HostWrite,
  timeoutMs = SECRET_WRITE_TIMEOUT_MS,
): Promise<void> {
  return viaGateway(() => grpc.deleteSecret({ ...at, ...write }, { timeoutMs }));
}

export function putHostRoutes(
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; host: string },
  write: HostWrite,
  timeoutMs = PUT_HOST_ROUTES_TIMEOUT_MS,
): Promise<void> {
  return viaGateway(() => grpc.putHostRoutes({ ...at, ...write }, { timeoutMs }));
}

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

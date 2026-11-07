import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { BrainThresholdLockRequest } from '@magnet/api-contract';
import type { BrainThreshold, BrainThresholdChange } from '@magnet/api-contract';
import type { BrainAdmin, Threshold, ThresholdChange } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';

/** The slice of the brain route context the threshold handlers use. */
export interface ThresholdCtx {
  admin: Client<typeof BrainAdmin>;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
  m: string[];
  q: URLSearchParams;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_TOO_LARGE = 413;
const MAX_BODY_BYTES = 1024;
const NAME = /^[a-zA-Z]{1,40}$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const INTEGER = /^-?\d{1,15}$/;

/** `changes` has no `:name` segment, and the `:name` routes need a `/lock` or `/unlock` suffix, so none shadows another. */
const THRESHOLDS = /^\/v1\/me\/brain\/thresholds$/;
const THRESHOLD_CHANGES = /^\/v1\/me\/brain\/thresholds\/changes$/;
const THRESHOLD_LOCK = /^\/v1\/me\/brain\/thresholds\/([^/]+)\/lock$/;
const THRESHOLD_UNLOCK = /^\/v1\/me\/brain\/thresholds\/([^/]+)\/unlock$/;

/**
 * Map a BrainAdmin threshold to its public JSON.
 * @param t - the threshold message.
 * @returns the snake_case body; an empty update time becomes null.
 */
export const toThresholdJson = (t: Threshold): BrainThreshold => ({
  name: t.name,
  value: t.value,
  floor: t.floor,
  ceiling: t.ceiling,
  locked: t.locked,
  default_value: t.defaultValue,
  reason: t.reason,
  updated_at: t.updatedAt === '' ? null : t.updatedAt,
});

/**
 * Map a BrainAdmin threshold change to its public JSON.
 * @param c - the change message.
 * @returns the snake_case body.
 */
export const toThresholdChangeJson = (c: ThresholdChange): BrainThresholdChange => ({
  id: c.id,
  name: c.name,
  old_value: c.oldValue,
  new_value: c.newValue,
  reason: c.reason,
  kind: c.kind,
  at: c.at,
});

const invalid = (res: ServerResponse, message: string): void => {
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', message);
};

/** The decoded, validated `:name` capture; answers 400 and returns undefined when bad. */
function nameOf(c: ThresholdCtx): string | undefined {
  let name: string;
  try {
    name = decodeURIComponent(c.m[1] ?? '');
  } catch {
    name = '';
  }
  if (NAME.test(name)) return name;
  invalid(c.res, 'invalid threshold name');
  return undefined;
}

const hasBody = (req: IncomingMessage): boolean =>
  req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] ?? '0') !== '0';

/** The lock body; an absent body is `{}`. Answers 400 / 413 and returns undefined when bad. */
async function lockBody(c: ThresholdCtx): Promise<BrainThresholdLockRequest | undefined> {
  if (!hasBody(c.req)) return {};
  let raw: unknown;
  try {
    raw = await readJsonBody(c.req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(c.res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
    raw = undefined;
  }
  const parsed = BrainThresholdLockRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  invalid(c.res, 'invalid fields: value');
  return undefined;
}

/** `GET /v1/me/brain/thresholds`. */
export async function listThresholds(c: ThresholdCtx): Promise<void> {
  const out = await c.admin.listThresholds({ userId: c.userId });
  sendJson(c.res, HTTP_OK, { thresholds: out.thresholds.map(toThresholdJson) });
}

/** `POST /v1/me/brain/thresholds/:name/lock`, body `{value?}`. */
export async function lockThreshold(c: ThresholdCtx): Promise<void> {
  const name = nameOf(c);
  if (name === undefined) return;
  const input = await lockBody(c);
  if (input === undefined) return;
  const out = await c.admin.lockThreshold({
    userId: c.userId,
    name,
    ...(input.value === undefined ? {} : { value: input.value }),
  });
  sendJson(c.res, HTTP_OK, toThresholdJson(out));
}

/** `POST /v1/me/brain/thresholds/:name/unlock`. */
export async function unlockThreshold(c: ThresholdCtx): Promise<void> {
  const name = nameOf(c);
  if (name === undefined) return;
  sendJson(
    c.res,
    HTTP_OK,
    toThresholdJson(await c.admin.unlockThreshold({ userId: c.userId, name })),
  );
}

/** `GET /v1/me/brain/thresholds/changes?limit=`; the limit defaults to 50 and is clamped to 1..200. */
export async function listThresholdChanges(c: ThresholdCtx): Promise<void> {
  const raw = c.q.get('limit');
  if (raw !== null && !INTEGER.test(raw)) return invalid(c.res, 'invalid query parameters: limit');
  const limit = raw === null ? DEFAULT_LIMIT : Math.min(MAX_LIMIT, Math.max(1, Number(raw)));
  const out = await c.admin.listThresholdChanges({ userId: c.userId, limit });
  sendJson(c.res, HTTP_OK, { changes: out.changes.map(toThresholdChangeJson) });
}

/** The threshold routes, spliced into the brain ROUTES table. */
export const THRESHOLD_ROUTES: readonly {
  method: string;
  pattern: RegExp;
  handler: (c: ThresholdCtx) => Promise<void>;
}[] = [
  { method: 'GET', pattern: THRESHOLDS, handler: listThresholds },
  { method: 'GET', pattern: THRESHOLD_CHANGES, handler: listThresholdChanges },
  { method: 'POST', pattern: THRESHOLD_LOCK, handler: lockThreshold },
  { method: 'POST', pattern: THRESHOLD_UNLOCK, handler: unlockThreshold },
];

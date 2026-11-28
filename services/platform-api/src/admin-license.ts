/**
 * `PUT /v1/admin/license` (#977 slice E): an administrator saves the license key. The caller has
 * already passed the admin check in `handleAdmin`. The key is never echoed, returned or logged:
 * there is no GET for it, the answer is the status object `GET /v1/me` has, and the logs carry only
 * `{ userId, keyId, state }`.
 *
 * - `MAGNET_LICENSE_KEY` set (non-empty after removing whitespace): 409, nothing written. The
 *   environment always wins.
 * - The key must be well formed (`mlk_` prefix, at most 4096 characters after whitespace is
 *   removed). Whether it is valid is the license server's answer: the key is saved, a lease request
 *   is made at once, and the answer carries the resulting state (`active`, `revoked`, `invalid` with
 *   its reason, or `unregistered` when the license server could not be reached).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  LICENSE_KEY_MAX_CHARS,
  normalizeLicenseKey,
  readJsonOr413,
  sendError,
  sendJson,
} from '@magnet/service-kit';
import { isEnvironmentKeySet, readLicense, saveLicenseKey } from './license-status.js';
import type { LicenseDeps } from './license-status.js';

/** Path of the license key write. */
export const LICENSE_PATH = '/v1/admin/license';

/** Dependencies of {@link saveLicense}. */
export interface AdminLicenseDeps extends LicenseDeps {
  /**
   * Makes a lease request now (the lease loop's `runNow`) and drops the cached cap. Absent when the
   * loop is not running; the key is then saved and the state answered without a request.
   */
  renewLease?: (() => Promise<unknown>) | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_INTERNAL_ERROR = 500;
/** Room for a 4096-character key with the JSON and the whitespace around it. */
const MAX_BODY_BYTES = 8192;

/** The `key` of a request body, or undefined when the body is not an object with a string `key`. */
function keyOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const key = (body as Record<string, unknown>)['key'];
  return typeof key === 'string' ? key : undefined;
}

/** Answer 400 with one of the fixed codes. */
function refuse(res: ServerResponse, code: string, message: string): void {
  sendError(res, HTTP_BAD_REQUEST, code, message);
}

/** The normalised key of the body, or the 400 that was sent (undefined). */
async function readKey(req: IncomingMessage, res: ServerResponse): Promise<string | undefined> {
  const body = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (body === null) return undefined;
  const raw = keyOf(body);
  if (raw === undefined) return void refuse(res, 'invalid_body', 'invalid body');
  if (raw.replace(/\s+/g, '').length > LICENSE_KEY_MAX_CHARS) {
    return void refuse(res, 'key_too_large', 'license key too long');
  }
  const key = normalizeLicenseKey(raw);
  if (key.ok) return key.key;
  return key.reason === 'empty'
    ? void refuse(res, 'key_empty', 'license key is empty')
    : void refuse(res, 'key_malformed', 'license key is not a Magnet license key');
}

/** Writes the key; answers 500 without the key or the database text, and returns whether it did. */
async function write(
  deps: AdminLicenseDeps,
  args: { key: string; userId: string },
  res: ServerResponse,
): Promise<boolean> {
  try {
    await saveLicenseKey(deps.pool, args.key, args.userId);
    return true;
  } catch (err) {
    // The database error is not logged: its detail can carry the row, which holds the key.
    const code = String((err as { code?: unknown }).code);
    deps.logger?.error({ event: 'license.save_failed', pgCode: code }, 'license save failed');
    sendError(res, HTTP_INTERNAL_ERROR, 'internal_error', 'internal server error');
    return false;
  }
}

/**
 * Handle `PUT /v1/admin/license`. Never throws for a bad body; a failed write answers 500
 * `internal_error` without the key or the database error text.
 * @param deps - pool, environment key, license server URL, clock, logger and the lease trigger.
 * @param userId - the administrator.
 * @param req - request, body `{ "key": string }`.
 * @param res - response: 200 `{ license }` with the state after the lease request.
 */
export async function saveLicense(
  deps: AdminLicenseDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (isEnvironmentKeySet(deps.licenseKey)) {
    const message = 'the license key is set in the server environment';
    return sendError(res, HTTP_CONFLICT, 'key_from_environment', message);
  }
  const key = await readKey(req, res);
  if (key === undefined) return;
  if (!(await write(deps, { key, userId }, res))) return;
  await deps.renewLease?.();
  const license = await readLicense(deps, true);
  const keyId = license !== undefined && 'keyId' in license ? license.keyId : undefined;
  deps.logger?.info(
    { event: 'license.saved', userId, keyId, state: license?.state },
    'license key saved',
  );
  sendJson(res, HTTP_OK, { license: license ?? null });
}

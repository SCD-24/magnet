/**
 * `PUT /v1/admin/license` (#977 slice E): an administrator saves the license key. The caller has
 * already passed the admin check in `handleAdmin`. The key is never echoed, returned or logged:
 * there is no GET for it, the answer is the status object `GET /v1/me` has, and the logs carry only
 * `{ userId, keyId, state }`.
 *
 * - `MAGNET_LICENSE_KEY` set (non-empty after normalising): 409, nothing written. The environment
 *   always wins.
 * - The key is checked by `verifyLicenseKey` with no options: the embedded public keys and the
 *   embedded withdrawn list. Only a key that verifies is saved; a correctly signed but expired key
 *   is saved too (renewing an old key is a real case, and the page shows the state).
 * - The five internal failure reasons collapse into `key_invalid`; `key_revoked` is reachable only
 *   with a correctly signed key.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  LICENSE_KEY_MAX_CHARS,
  normalizeLicenseKey,
  readJsonOr413,
  sendError,
  sendJson,
  verifyLicenseKey,
} from '@magnet/service-kit';
import type { LicenseKeyResult, Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { isEnvironmentKeySet, readLicense, saveLicenseKey } from './license-status.js';
import type { LicenseDeps } from './license-status.js';

/** Path of the license key write. */
export const LICENSE_PATH = '/v1/admin/license';

/** Dependencies of {@link saveLicense}. */
export interface AdminLicenseDeps {
  pool: pg.Pool;
  /** MAGNET_LICENSE_KEY as configured; never logged or returned. */
  licenseKey?: string | undefined;
  now?: (() => number) | undefined;
  logger?: Logger | undefined;
  /** Test seam; production never sets it, so the real verifier with the embedded keys runs. */
  licenseVerifier?: LicenseDeps['licenseVerifier'];
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_INTERNAL_ERROR = 500;
/** The same cap as the verifier's raw input limit, with room for the JSON around the key. */
const MAX_BODY_BYTES = 8192;

/** The `key` of a request body, or undefined when the body is not an object with a string `key`. */
function keyOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const key = (body as Record<string, unknown>)['key'];
  return typeof key === 'string' ? key : undefined;
}

/** Answer 400 with one of the fixed codes of the table in the design (#977 slice E, D4). */
function refuse(res: ServerResponse, code: string, message: string): void {
  sendError(res, HTTP_BAD_REQUEST, code, message);
}

/** Runs the verifier: the real one with the embedded keys, unless a test passed its own. */
async function check(deps: AdminLicenseDeps, key: string): Promise<LicenseKeyResult> {
  return (deps.licenseVerifier ?? verifyLicenseKey)(key);
}

/** The key of the body, normalised, or the 400 that was sent (undefined). */
async function readKey(req: IncomingMessage, res: ServerResponse): Promise<string | undefined> {
  const body = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (body === null) return undefined;
  const raw = keyOf(body);
  if (raw === undefined) return void refuse(res, 'invalid_body', 'invalid body');
  const key = normalizeLicenseKey(raw);
  if (key === '') return void refuse(res, 'key_empty', 'license key is empty');
  if (key.length > LICENSE_KEY_MAX_CHARS) {
    return void refuse(res, 'key_too_large', 'license key too long');
  }
  return key;
}

/** Writes the key; answers 500 without the key or the database text, and returns whether it did. */
async function write(
  deps: AdminLicenseDeps,
  args: { key: string; keyId: string; userId: string },
  res: ServerResponse,
): Promise<boolean> {
  try {
    await saveLicenseKey(deps.pool, args.key, args.keyId, args.userId);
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
 * @param deps - pool, environment key, clock, logger and the test seam.
 * @param userId - the administrator.
 * @param req - request, body `{ "key": string }`.
 * @param res - response.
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
  const result = await check(deps, key);
  if (!result.ok) {
    return result.reason === 'revoked'
      ? refuse(res, 'key_revoked', 'license key was withdrawn')
      : refuse(res, 'key_invalid', 'license key is not valid');
  }
  const { keyId } = result.claims;
  if (!(await write(deps, { key, keyId, userId }, res))) return;
  const license = await readLicense(deps, true);
  const event = { event: 'license.saved', userId, keyId, state: license?.state };
  deps.logger?.info(event, 'license key saved');
  sendJson(res, HTTP_OK, { license: license ?? null });
}

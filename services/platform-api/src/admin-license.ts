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

export const LICENSE_PATH = '/v1/admin/license';

export interface AdminLicenseDeps extends LicenseDeps {
  renewLease?: (() => Promise<unknown>) | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_INTERNAL_ERROR = 500;
const MAX_BODY_BYTES = 8192;

function keyOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const key = (body as Record<string, unknown>)['key'];
  return typeof key === 'string' ? key : undefined;
}

function refuse(res: ServerResponse, code: string, message: string): void {
  sendError(res, HTTP_BAD_REQUEST, code, message);
}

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

async function write(
  deps: AdminLicenseDeps,
  args: { key: string; userId: string },
  res: ServerResponse,
): Promise<boolean> {
  try {
    await saveLicenseKey(deps.pool, args.key, args.userId);
    return true;
  } catch (err) {
    const code = String((err as { code?: unknown }).code);
    deps.logger?.error({ event: 'license.save_failed', pgCode: code }, 'license save failed');
    sendError(res, HTTP_INTERNAL_ERROR, 'internal_error', 'internal server error');
    return false;
  }
}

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

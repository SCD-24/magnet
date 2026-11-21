/**
 * The user's follow-up setting: `GET /v1/me/dev-settings` reads it from the development settings
 * store (the defaults while the user has no value) and `PUT /v1/me/dev-settings` changes it
 * through `runtime.dev_user_setting_set` (migration 0205) as platform_api_plans inside the user's
 * transaction; the function takes the user from app.user_id and a missing field is left as it is.
 * The routes exist only while NATIVE_DEVELOPMENT is on; with it off they answer 404 `not_found`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DevSettingsView } from '@magnet/api-contract/dev-settings';
import { DevUserSettings, PutDevUserSettingsBody } from '@magnet/api-contract/plan-view';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { loadDevSettings } from './development-store.js';
import type { SetupDeps } from './setup-skill-rows.js';

/** Path of the user's follow-up setting. */
export const DEV_SETTINGS_PATH = '/v1/me/dev-settings';

/** Dependencies of the follow-up setting routes. */
export type DevSettingsDeps = Pick<SetupDeps, 'pool' | 'nativeDevelopment'>;

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_UNPROCESSABLE = 422;
const MAX_BODY_BYTES = 1024;
/** SQLSTATE of RAISE EXCEPTION, the refusal of a plan function. */
const REFUSAL_STATE = 'P0001';
const REFUSAL_INVALID = 'plan_invalid';
const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';
const SET_SQL = 'SELECT runtime.dev_user_setting_set($1, $2) AS r';
/**
 * What a user without a row has: the defaults of the catalogue,
 * packages/api-contract/src/dev-settings.ts.
 */
const DEFAULT_SETTINGS: DevUserSettings = { follow_up: true, follow_up_days: 7 };

/**
 * Whether a request is `GET` or `PUT /v1/me/dev-settings`.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isDevSettingsRoute(method: string | undefined, path: string): boolean {
  return path === DEV_SETTINGS_PATH && (method === 'GET' || method === 'PUT');
}

/** Answer 422 `invalid_body`. */
function invalidBody(res: ServerResponse): void {
  sendError(res, HTTP_UNPROCESSABLE, 'invalid_body', 'invalid body');
}

/** The stored setting as the view has it, the defaults without a row. */
function toSettings(row: Record<string, unknown> | undefined): DevUserSettings {
  if (row === undefined) return DEFAULT_SETTINGS;
  return DevUserSettings.parse({
    follow_up: row['follow_up'],
    follow_up_days: row['follow_up_days'],
  });
}

/** The user's values of the store as the view has them, the defaults for a key without one. */
function fromView(view: DevSettingsView): DevUserSettings {
  return DevUserSettings.parse({
    follow_up: view.values.follow_up?.value ?? DEFAULT_SETTINGS.follow_up,
    follow_up_days: view.values.follow_up_days?.value ?? DEFAULT_SETTINGS.follow_up_days,
  });
}

/** Handle `GET /v1/me/dev-settings`. */
async function read(deps: DevSettingsDeps, userId: string, res: ServerResponse): Promise<void> {
  const view = await loadDevSettings(deps.pool, userId, null, null);
  sendJson(res, HTTP_OK, fromView(view));
}

/** Handle `PUT /v1/me/dev-settings`. */
async function write(
  deps: DevSettingsDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const body = PutDevUserSettingsBody.safeParse(raw);
  if (!body.success) return invalidBody(res);
  try {
    const stored = await withUserContext(deps.pool, userId, async (c) => {
      await c.query(ROLE_SQL);
      const params = [body.data.follow_up ?? null, body.data.follow_up_days ?? null];
      return (await c.query<{ r: Record<string, unknown> }>(SET_SQL, params)).rows[0]?.r;
    });
    sendJson(res, HTTP_OK, toSettings(stored));
  } catch (err) {
    const refused = err instanceof Error && (err as { code?: unknown }).code === REFUSAL_STATE;
    if (!refused || (err as Error).message !== REFUSAL_INVALID) throw err;
    invalidBody(res);
  }
}

/**
 * Route a request to the follow-up setting handlers.
 * @param deps - pool and the NATIVE_DEVELOPMENT flag.
 * @param userId - authenticated caller; the only user whose setting a route may read or change.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a follow-up setting route.
 */
export function dispatchDevSettings(
  deps: DevSettingsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isDevSettingsRoute(req.method, path)) return null;
  if (deps.nativeDevelopment !== true) {
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    return Promise.resolve();
  }
  return req.method === 'PUT' ? write(deps, userId, req, res) : read(deps, userId, res);
}

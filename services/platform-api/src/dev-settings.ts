import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DevSettingsView } from '@magnet/api-contract/dev-settings';
import { DevUserSettings, PutDevUserSettingsBody } from '@magnet/api-contract/plan-view';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { loadDevSettings } from './development-store.js';
import type { SetupDeps } from './setup-skill-rows.js';

export const DEV_SETTINGS_PATH = '/v1/me/dev-settings';

export type DevSettingsDeps = Pick<SetupDeps, 'pool' | 'nativeDevelopment'>;

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_UNPROCESSABLE = 422;
const MAX_BODY_BYTES = 1024;
const REFUSAL_STATE = 'P0001';
const REFUSAL_INVALID = 'plan_invalid';
const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';
const SET_SQL = 'SELECT runtime.dev_user_setting_set($1, $2) AS r';
const DEFAULT_SETTINGS: DevUserSettings = { follow_up: true, follow_up_days: 7 };

export function isDevSettingsRoute(method: string | undefined, path: string): boolean {
  return path === DEV_SETTINGS_PATH && (method === 'GET' || method === 'PUT');
}

function invalidBody(res: ServerResponse): void {
  sendError(res, HTTP_UNPROCESSABLE, 'invalid_body', 'invalid body');
}

function toSettings(row: Record<string, unknown> | undefined): DevUserSettings {
  if (row === undefined) return DEFAULT_SETTINGS;
  return DevUserSettings.parse({
    follow_up: row['follow_up'],
    follow_up_days: row['follow_up_days'],
  });
}

function fromView(view: DevSettingsView): DevUserSettings {
  return DevUserSettings.parse({
    follow_up: view.values.follow_up?.value ?? DEFAULT_SETTINGS.follow_up,
    follow_up_days: view.values.follow_up_days?.value ?? DEFAULT_SETTINGS.follow_up_days,
  });
}

async function read(deps: DevSettingsDeps, userId: string, res: ServerResponse): Promise<void> {
  const view = await loadDevSettings(deps.pool, userId, null, null);
  sendJson(res, HTTP_OK, fromView(view));
}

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

import type { IncomingMessage, ServerResponse } from 'node:http';
import { PutUserPreferences, Theme } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';

export const USER_PREFERENCES_PATH = '/v1/me/preferences';

export interface UserPreferencesDeps {
  pool: pg.Pool;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const MAX_BODY_BYTES = 1024;
const DEFAULT_THEME: Theme = 'auto';

const SELECT_SQL = `SELECT theme FROM runtime.user_preferences
  WHERE user_id = current_setting('app.user_id', true)`;
const UPSERT_SQL = `INSERT INTO runtime.user_preferences (user_id, theme)
  VALUES (current_setting('app.user_id', true), $1)
  ON CONFLICT (user_id) DO UPDATE SET theme = EXCLUDED.theme, updated_at = now()`;

export function isUserPreferencesRoute(method: string | undefined, path: string): boolean {
  return path === USER_PREFERENCES_PATH && (method === 'GET' || method === 'PUT');
}

async function getPreferences(
  deps: UserPreferencesDeps,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  const result = await withUserContext(deps.pool, userId, (c) => c.query(SELECT_SQL));
  const stored = Theme.safeParse((result.rows[0] as { theme?: unknown } | undefined)?.theme);
  sendJson(res, HTTP_OK, { theme: stored.success ? stored.data : DEFAULT_THEME });
}

async function parseBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutUserPreferences | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const parsed = PutUserPreferences.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'theme must be auto, light or dark');
  return undefined;
}

async function putPreferences(
  deps: UserPreferencesDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await parseBody(req, res);
  if (body === undefined) return;
  await withUserContext(deps.pool, userId, (c) => c.query(UPSERT_SQL, [body.theme]));
  sendJson(res, HTTP_OK, { theme: body.theme });
}

export function dispatchUserPreferences(
  deps: UserPreferencesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isUserPreferencesRoute(req.method, path)) return null;
  if (req.method === 'PUT') return putPreferences(deps, userId, req, res);
  return getPreferences(deps, userId, res);
}

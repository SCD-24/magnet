import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  PutSystemGuidance,
  SYSTEM_GUIDANCE_MAX_CHARS,
  SYSTEM_GUIDANCE_SECTIONS,
} from '@magnet/api-contract/system-guidance';
import type { SystemGuidanceSection } from '@magnet/api-contract/system-guidance';
import { readGuidanceOverrides, withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';

export const SYSTEM_GUIDANCE_PATH = '/v1/me/system-guidance';

export const SYSTEM_GUIDANCE_KEY_PATH = /^\/v1\/me\/system-guidance\/([^/]+)$/;

export interface SystemGuidanceDeps {
  pool: pg.Pool;
}

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const UTF8_MAX_BYTES = 6;
const ENVELOPE_BYTES = 256;
const MAX_BODY_BYTES = SYSTEM_GUIDANCE_MAX_CHARS * UTF8_MAX_BYTES + ENVELOPE_BYTES;

const UPSERT_SQL = `INSERT INTO runtime.user_system_guidance (user_id, key, text)
  VALUES (current_setting('app.user_id', true), $1, $2)
  ON CONFLICT (user_id, key) DO UPDATE SET text = excluded.text, updated_at = now()`;
const DELETE_SQL = `DELETE FROM runtime.user_system_guidance
  WHERE user_id = current_setting('app.user_id', true) AND key = $1`;

export function isSystemGuidanceRoute(method: string | undefined, path: string): boolean {
  if (path === SYSTEM_GUIDANCE_PATH) return method === 'GET';
  return (method === 'PUT' || method === 'DELETE') && SYSTEM_GUIDANCE_KEY_PATH.test(path);
}

function toSection(
  def: (typeof SYSTEM_GUIDANCE_SECTIONS)[number],
  override: string | undefined,
): SystemGuidanceSection {
  return {
    key: def.key,
    title: def.title,
    description: def.description,
    text: override ?? def.defaultText,
    defaultText: def.defaultText,
    customized: override !== undefined,
  };
}

async function listSections(
  deps: SystemGuidanceDeps,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  const overrides = await withUserContext(deps.pool, userId, (c) =>
    readGuidanceOverrides(c, userId),
  );
  const sections = SYSTEM_GUIDANCE_SECTIONS.map((d) => toSection(d, overrides.get(d.key)));
  sendJson(res, HTTP_OK, { sections });
}

async function parseBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutSystemGuidance | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const parsed = PutSystemGuidance.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'text must be 1-4000 characters');
  return undefined;
}

async function putSection(
  deps: SystemGuidanceDeps,
  userId: string,
  key: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const def = SYSTEM_GUIDANCE_SECTIONS.find((s) => s.key === key);
  if (def === undefined) return unknownKey(res);
  const body = await parseBody(req, res);
  if (body === undefined) return;
  await withUserContext(deps.pool, userId, (c) => c.query(UPSERT_SQL, [key, body.text]));
  sendJson(res, HTTP_OK, toSection(def, body.text));
}

async function deleteSection(
  deps: SystemGuidanceDeps,
  userId: string,
  key: string,
  res: ServerResponse,
): Promise<void> {
  if (!SYSTEM_GUIDANCE_SECTIONS.some((s) => s.key === key)) return unknownKey(res);
  await withUserContext(deps.pool, userId, (c) => c.query(DELETE_SQL, [key]));
  res.writeHead(HTTP_NO_CONTENT).end();
}

function unknownKey(res: ServerResponse): void {
  sendError(res, HTTP_BAD_REQUEST, 'unknown_key', 'unknown guidance section');
}

export function dispatchSystemGuidance(
  deps: SystemGuidanceDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSystemGuidanceRoute(req.method, path)) return null;
  if (path === SYSTEM_GUIDANCE_PATH) return listSections(deps, userId, res);
  const key = SYSTEM_GUIDANCE_KEY_PATH.exec(path)?.[1] ?? '';
  if (req.method === 'PUT') return putSection(deps, userId, key, req, res);
  return deleteSection(deps, userId, key, res);
}

import type { IncomingMessage, ServerResponse } from 'node:http';
import { SkillRollbackRequest } from '@magnet/api-contract';
import type { SkillVersionList } from '@magnet/api-contract';
import { SKILL_KEY_PATTERN, SkillBody, builtinSkill } from '@magnet/api-contract/skills';
import { getVersion, listVersions, withUserContext } from '@magnet/db';
import type { SkillVersion } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { isHiddenSkill } from './skill-defaults.js';
import { saveOverride, updateCustom } from './skills-store.js';
import type { SkillsDeps } from './skills.js';

/** Path of one skill's version list (GET); capture 1 is the skill key. */
export const SKILL_VERSIONS_PATH = /^\/v1\/me\/skills\/([^/]+)\/versions$/;
/** Path of rolling one skill back (POST); capture 1 is the skill key. */
export const SKILL_ROLLBACK_PATH = /^\/v1\/me\/skills\/([^/]+)\/rollback$/;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
/** Room for `{"version": <integer>}`. */
const MAX_BODY_BYTES = 256;

/** One request to a skill-version route. */
interface Ctx {
  deps: SkillsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

/**
 * Whether a request is one of the skill-version routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isSkillVersionsRoute(method: string | undefined, path: string): boolean {
  if (SKILL_VERSIONS_PATH.test(path)) return method === 'GET';
  return SKILL_ROLLBACK_PATH.test(path) && method === 'POST';
}

const toWire = (v: SkillVersion) => ({
  version: v.version,
  name: v.name,
  description: v.description,
  instructions: v.instructions,
  origin: v.origin,
  created_at: v.createdAt.toISOString(),
});

function notFound(res: ServerResponse, code: 'unknown_skill' | 'unknown_version'): void {
  sendError(
    res,
    HTTP_NOT_FOUND,
    code,
    code === 'unknown_skill' ? 'unknown skill' : 'unknown version',
  );
}

/** Whether `key` can name a skill; answers 404 when not. */
function validKey(c: Ctx, key: string): boolean {
  if (builtinSkill(key) !== undefined || SKILL_KEY_PATTERN.test(key)) return true;
  notFound(c.res, 'unknown_skill');
  return false;
}

async function listSkillVersions(c: Ctx, key: string): Promise<void> {
  if (!validKey(c, key)) return;
  const rows = await withUserContext(c.deps.pool, c.userId, (client) => listVersions(client, key));
  // A hidden key does the same read as an unknown one, so even a failing read answers alike.
  if (rows.length === 0 || isHiddenSkill(c.deps, key)) return notFound(c.res, 'unknown_skill');
  const body: SkillVersionList = { versions: rows.map(toWire) };
  sendJson(c.res, HTTP_OK, body);
}

/** The validated rollback body, or undefined after answering 400 / 413. */
async function parseRollback(c: Ctx): Promise<SkillRollbackRequest | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(c.req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(c.res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
  }
  const parsed = SkillRollbackRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: version');
  return undefined;
}

/** Re-save `texts` as the head through the same store path as a user edit, origin 'rollback'. */
function restore(c: Ctx, key: string, texts: SkillBody) {
  const def = builtinSkill(key);
  return withUserContext(c.deps.pool, c.userId, (client) =>
    def === undefined
      ? updateCustom(client, c.userId, key, texts, 'rollback')
      : saveOverride(client, c.userId, def, texts, 'rollback'),
  );
}

async function rollback(c: Ctx, key: string): Promise<void> {
  if (!validKey(c, key)) return;
  const body = await parseRollback(c);
  if (body === undefined) return;
  const found = await withUserContext(c.deps.pool, c.userId, (client) =>
    getVersion(client, key, body.version),
  );
  if (found === undefined || isHiddenSkill(c.deps, key)) return notFound(c.res, 'unknown_version');
  const texts = SkillBody.safeParse({
    name: found.name,
    description: found.description,
    instructions: found.instructions,
  });
  const saved = texts.success ? await restore(c, key, texts.data) : undefined;
  if (saved === undefined) {
    return sendError(
      c.res,
      HTTP_CONFLICT,
      'skill_gone',
      'skill no longer exists or cannot be restored',
    );
  }
  sendJson(c.res, HTTP_OK, saved);
}

/**
 * Handle `GET /v1/me/skills/:key/versions` (every saved version, newest first; 404 for a key
 * that never had one) and `POST /v1/me/skills/:key/rollback` (`{version}`: the version's texts
 * become the head through the normal edit path and a new 'rollback' version is appended; 404
 * for an unknown version, 409 when the skill no longer exists). A hidden key (see
 * {@link isHiddenSkill}) answers as an unknown one: 404 `unknown_skill` on the list, 404
 * `unknown_version` on a well-formed rollback.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no skill-version route matches.
 */
export function dispatchSkillVersions(
  deps: SkillsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSkillVersionsRoute(req.method, path)) return null;
  const c = { deps, userId, req, res };
  const listKey = SKILL_VERSIONS_PATH.exec(path)?.[1];
  if (listKey !== undefined) return listSkillVersions(c, listKey);
  return rollback(c, SKILL_ROLLBACK_PATH.exec(path)?.[1] ?? '');
}

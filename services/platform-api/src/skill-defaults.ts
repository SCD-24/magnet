import type { IncomingMessage, ServerResponse } from 'node:http';
import { NATIVE_DEVELOPMENT_SKILL_KEYS, PutSkillDefault } from '@magnet/api-contract/skills';
import type { Skill } from '@magnet/api-contract/skills';
import {
  clearUserSkillDefault,
  setUserSkillDefault,
  userSkills,
  withUserContext,
} from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { lockSkills } from './skills-store.js';
import type { SkillsDeps } from './skills.js';

export const SKILL_DEFAULT_PATH = /^\/v1\/me\/skills\/([^/]+)\/default$/;

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_LARGE = 413;
const MAX_BODY_BYTES = 1024;

interface Ctx {
  deps: SkillsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

export function isHiddenSkill(deps: Pick<SkillsDeps, 'nativeDevelopment'>, key: string): boolean {
  const gated: readonly string[] = NATIVE_DEVELOPMENT_SKILL_KEYS;
  return deps.nativeDevelopment !== true && gated.includes(key);
}

export function hiddenSkillKeys(deps: Pick<SkillsDeps, 'nativeDevelopment'>): string[] {
  return NATIVE_DEVELOPMENT_SKILL_KEYS.filter((key) => isHiddenSkill(deps, key));
}

export function visibleSkills<T extends { key: string }>(
  deps: Pick<SkillsDeps, 'nativeDevelopment'>,
  skills: T[],
): T[] {
  return skills.filter((s) => !isHiddenSkill(deps, s.key));
}

export function visibleSkillKeys(
  deps: Pick<SkillsDeps, 'nativeDevelopment'>,
  keys: readonly string[],
): string[] {
  return keys.filter((key) => !isHiddenSkill(deps, key));
}

export function isSkillDefaultsRoute(method: string | undefined, path: string): boolean {
  return SKILL_DEFAULT_PATH.test(path) && (method === 'PUT' || method === 'DELETE');
}

function unknownSkill(res: ServerResponse): void {
  sendError(res, HTTP_NOT_FOUND, 'unknown_skill', 'unknown skill');
}

async function parseBody(c: Ctx): Promise<PutSkillDefault | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(c.req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(c.res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
  }
  const parsed = PutSkillDefault.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: enabled');
  return undefined;
}

function withSkill<T>(
  c: Ctx,
  key: string,
  write: (client: pg.PoolClient, skill: Skill) => Promise<T>,
): Promise<T | undefined> {
  return withUserContext(c.deps.pool, c.userId, async (client) => {
    await lockSkills(client, c.userId);
    const skill = (await userSkills(client, c.userId)).find((s) => s.key === key);
    return skill === undefined ? undefined : write(client, skill);
  });
}

async function putDefault(c: Ctx, key: string): Promise<void> {
  const body = await parseBody(c);
  if (body === undefined) return;
  const saved = await withSkill(c, key, async (client, skill) => {
    await setUserSkillDefault(client, c.userId, key, body.enabled);
    return { ...skill, defaultEnabled: body.enabled };
  });
  if (saved === undefined) return unknownSkill(c.res);
  sendJson(c.res, HTTP_OK, saved);
}

async function deleteDefault(c: Ctx, key: string): Promise<void> {
  const found = await withSkill(c, key, async (client) => {
    await clearUserSkillDefault(client, c.userId, key);
    return true;
  });
  if (found === undefined) return unknownSkill(c.res);
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

export function dispatchSkillDefaults(
  deps: SkillsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSkillDefaultsRoute(req.method, path)) return null;
  const key = SKILL_DEFAULT_PATH.exec(path)?.[1] ?? '';
  if (isHiddenSkill(deps, key)) {
    unknownSkill(res);
    return Promise.resolve();
  }
  const c = { deps, userId, req, res };
  return req.method === 'PUT' ? putDefault(c, key) : deleteDefault(c, key);
}

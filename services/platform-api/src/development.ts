import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEV_SETTINGS,
  DEV_STANDARDS_KEY,
  PutDevSettingsBody,
  devSettingLoosens,
  devSettingValue,
  isDevSettingKey,
  type DevSettingKey,
  type DevSettingValue,
  type DevSettingsView,
} from '@magnet/api-contract/dev-settings';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { ownedAgent } from './agent-setup.js';
import { hasFreshStepUp } from './channels.js';
import {
  loadDevSettings,
  lockDevSettings,
  putDevSettings,
  readDevSettings,
  type DevSettingsCatalogue,
} from './development-store.js';
import { dispatchStandards, isStandardsRoute } from './development-standards.js';
import { ULID } from './paging.js';
import type { SetupDeps } from './setup-skill-rows.js';

export const ME_DEVELOPMENT_PATH = '/v1/me/development';
export const AGENT_DEVELOPMENT_PATH = /^\/v1\/agents\/([^/]+)\/development$/;

export type DevelopmentDeps = Pick<SetupDeps, 'pool' | 'agents' | 'nativeDevelopment'>;

export interface DevelopmentCaller {
  userId: string;
  acr?: string | undefined;
  authTime?: number | undefined;
}

interface Target {
  scope: 'user' | 'agent';
  agentId: string | null;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const MS_PER_SEC = 1000;
const MAX_BODY_BYTES = 16_384;
const REFUSAL_STATE = 'P0001';
const SQL_REFUSALS: Readonly<Record<string, number>> = {
  setting_scope: HTTP_UNPROCESSABLE,
  setting_invalid: HTTP_UNPROCESSABLE,
  setting_cap: HTTP_CONFLICT,
};
const NO_VIEW: DevSettingsView = { values: {} };

export function isDevelopmentRoute(method: string | undefined, path: string): boolean {
  const known = path === ME_DEVELOPMENT_PATH || AGENT_DEVELOPMENT_PATH.test(path);
  return (known && (method === 'GET' || method === 'PUT')) || isStandardsRoute(method, path);
}

function say(res: ServerResponse, status: number, code: string): undefined {
  sendError(res, status, code, code.replace(/_/g, ' '));
  return undefined;
}

function rawNames(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const { set, clear } = raw as { set?: unknown; clear?: unknown };
  const named = typeof set === 'object' && set !== null ? Object.keys(set) : [];
  return Array.isArray(clear) ? [...named, ...clear.map(String)] : named;
}

function ruleBroken(
  body: PutDevSettingsBody,
  scope: Target['scope'],
  catalogue: DevSettingsCatalogue,
): string | undefined {
  const set = Object.entries(body.set ?? {}) as [DevSettingKey, unknown][];
  const keys = [...set.map(([key]) => key), ...(body.clear ?? [])];
  if (keys.some((key) => !catalogue[key].on)) return 'setting_unknown';
  if (keys.some((key) => !catalogue[key].scopes.includes(scope))) return 'setting_scope';
  const invalid = set.some(([key, value]) => !devSettingValue(key).safeParse(value).success);
  return invalid ? 'setting_invalid' : undefined;
}

async function bodyOf(
  req: IncomingMessage,
  res: ServerResponse,
  scope: Target['scope'],
  catalogue: DevSettingsCatalogue,
): Promise<PutDevSettingsBody | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const unknown = rawNames(raw).some((n) => n === DEV_STANDARDS_KEY || !isDevSettingKey(n));
  if (unknown) return say(res, HTTP_UNPROCESSABLE, 'setting_unknown');
  const parsed = PutDevSettingsBody.safeParse(raw);
  if (!parsed.success) return say(res, HTTP_BAD_REQUEST, 'invalid_body');
  const broken = ruleBroken(parsed.data, scope, catalogue);
  if (broken !== undefined) return say(res, HTTP_UNPROCESSABLE, broken);
  return parsed.data;
}

function valueOf(view: DevSettingsView, key: DevSettingKey): DevSettingValue | undefined {
  return view.values[key]?.value as DevSettingValue | undefined;
}

function loosens(
  body: PutDevSettingsBody,
  target: Target,
  before: DevSettingsView,
  fallback: DevSettingsView,
): boolean {
  const set = Object.entries(body.set ?? {}) as [DevSettingKey, DevSettingValue][];
  const setLoosens = set.some(([key, after]) =>
    devSettingLoosens(key, valueOf(before, key), after),
  );
  return (
    setLoosens ||
    (body.clear ?? []).some((key) => {
      const own = before.values[key]?.source === target.scope;
      const after = own ? valueOf(fallback, key) : valueOf(before, key);
      return devSettingLoosens(key, valueOf(before, key), after);
    })
  );
}

function change(
  deps: DevelopmentDeps,
  caller: DevelopmentCaller,
  target: Target,
  body: PutDevSettingsBody,
  catalogue: DevSettingsCatalogue,
): Promise<DevSettingsView | undefined> {
  return withUserContext(deps.pool, caller.userId, async (c) => {
    await lockDevSettings(c, 'user', '');
    if (target.agentId !== null) await lockDevSettings(c, 'agent', target.agentId);
    const before = await readDevSettings(c, target.agentId, null, catalogue);
    const agent = target.agentId !== null;
    const fallback = agent ? await readDevSettings(c, null, null, catalogue) : NO_VIEW;
    const nowSec = Math.floor(Date.now() / MS_PER_SEC);
    if (loosens(body, target, before, fallback) && !hasFreshStepUp(caller, nowSec)) {
      return undefined;
    }
    const set = body.set ?? {};
    const clear = body.clear ?? [];
    await putDevSettings(c, { scope: target.scope, scopeId: target.agentId ?? '', set, clear });
    return readDevSettings(c, target.agentId, null, catalogue);
  });
}

function refusalOf(err: unknown): number | undefined {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== REFUSAL_STATE) {
    return undefined;
  }
  return Object.hasOwn(SQL_REFUSALS, err.message) ? SQL_REFUSALS[err.message] : undefined;
}

async function write(
  deps: DevelopmentDeps,
  caller: DevelopmentCaller,
  target: Target,
  body: PutDevSettingsBody,
  res: ServerResponse,
  catalogue: DevSettingsCatalogue,
): Promise<void> {
  try {
    const view = await change(deps, caller, target, body, catalogue);
    if (view === undefined) return say(res, HTTP_FORBIDDEN, 'step_up_required');
    sendJson(res, HTTP_OK, view);
  } catch (err) {
    const status = refusalOf(err);
    if (status === undefined) throw err;
    say(res, status, (err as Error).message);
  }
}

async function handle(
  deps: DevelopmentDeps,
  caller: DevelopmentCaller,
  target: Target,
  req: IncomingMessage,
  res: ServerResponse,
  catalogue: DevSettingsCatalogue,
): Promise<void> {
  const { agentId } = target;
  if (agentId !== null && !ULID.test(agentId)) return say(res, HTTP_BAD_REQUEST, 'invalid_id');
  const body = req.method === 'PUT' ? await bodyOf(req, res, target.scope, catalogue) : null;
  if (body === undefined) return;
  if (agentId !== null && (await ownedAgent(deps, caller.userId, agentId, res)) === undefined) {
    return;
  }
  if (body !== null) return write(deps, caller, target, body, res, catalogue);
  sendJson(res, HTTP_OK, await loadDevSettings(deps.pool, caller.userId, agentId, null, catalogue));
}

export function dispatchDevelopment(
  deps: DevelopmentDeps,
  caller: DevelopmentCaller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
  catalogue: DevSettingsCatalogue = DEV_SETTINGS,
): Promise<void> | null {
  if (!isDevelopmentRoute(req.method, path)) return null;
  if (deps.nativeDevelopment !== true) {
    say(res, HTTP_NOT_FOUND, 'not_found');
    return Promise.resolve();
  }
  const standards = dispatchStandards(deps, caller.userId, req, path, res);
  if (standards !== null) return standards;
  const agentId = AGENT_DEVELOPMENT_PATH.exec(path)?.[1] ?? null;
  const target: Target =
    agentId === null ? { scope: 'user', agentId } : { scope: 'agent', agentId };
  return handle(deps, caller, target, req, res, catalogue);
}

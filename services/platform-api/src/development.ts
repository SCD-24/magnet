/**
 * The development settings routes: `GET` and `PUT /v1/me/development` read and change the user
 * level, `GET` and `PUT /v1/agents/:id/development` one agent of the caller (its effective values
 * with their source). A write is checked against the catalogue, then judged on the effective value
 * before and after the change: one that lowers a safeguard needs a recent step-up, else 403
 * `step_up_required` and nothing is written. The scope locks, the read, the judgement and the one
 * call of `runtime.dev_setting_put` share one transaction. The routes exist only while
 * NATIVE_DEVELOPMENT is on; with it off they answer 404 `not_found`.
 */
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

/** Path of the user-level settings. */
export const ME_DEVELOPMENT_PATH = '/v1/me/development';
/** Path of an agent's settings; capture 1 is the agent id. */
export const AGENT_DEVELOPMENT_PATH = /^\/v1\/agents\/([^/]+)\/development$/;

/** Dependencies of the development settings routes. */
export type DevelopmentDeps = Pick<SetupDeps, 'pool' | 'agents' | 'nativeDevelopment'>;

/** The caller as far as these routes care. */
export interface DevelopmentCaller {
  userId: string;
  /** The `acr` claim; the step-up value proves a recent step-up. */
  acr?: string | undefined;
  /** The `auth_time` claim (epoch seconds); checked for step-up freshness. */
  authTime?: number | undefined;
}

/** Whose settings a request is about: the user level, or one agent. */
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
/** SQLSTATE of RAISE EXCEPTION, the refusal of a settings function. */
const REFUSAL_STATE = 'P0001';
/** The refusals of `runtime.dev_setting_put` and the status each answers. */
const SQL_REFUSALS: Readonly<Record<string, number>> = {
  setting_scope: HTTP_UNPROCESSABLE,
  setting_invalid: HTTP_UNPROCESSABLE,
  setting_cap: HTTP_CONFLICT,
};
const NO_VIEW: DevSettingsView = { values: {} };

/**
 * Whether a request is `GET` or `PUT` on one of the two development settings paths or one of the
 * two standards paths (development-standards.ts).
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isDevelopmentRoute(method: string | undefined, path: string): boolean {
  const known = path === ME_DEVELOPMENT_PATH || AGENT_DEVELOPMENT_PATH.test(path);
  return (known && (method === 'GET' || method === 'PUT')) || isStandardsRoute(method, path);
}

/** Answer `code` with `status` and the code as plain words. */
function say(res: ServerResponse, status: number, code: string): undefined {
  sendError(res, status, code, code.replace(/_/g, ' '));
  return undefined;
}

/** The names a raw body sets or clears, whatever they are; none when its shape is wrong. */
function rawNames(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const { set, clear } = raw as { set?: unknown; clear?: unknown };
  const named = typeof set === 'object' && set !== null ? Object.keys(set) : [];
  return Array.isArray(clear) ? [...named, ...clear.map(String)] : named;
}

/** The first rule a parsed body breaks for the scope, or undefined when it keeps them all. */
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

/** The parsed body; undefined after answering 413, 400 or 422. */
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

/** The effective value of the key in the view; undefined (the default) when it is not there. */
function valueOf(view: DevSettingsView, key: DevSettingKey): DevSettingValue | undefined {
  return view.values[key]?.value as DevSettingValue | undefined;
}

/**
 * Whether the write lowers a safeguard, judged on the effective values. A cleared key falls back
 * to `fallback` (the user level under an agent, else the default) only where the cleared scope's
 * own row applied; otherwise clearing it changes nothing.
 */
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

/**
 * Judge and write in one transaction; the view after the change, or undefined (nothing written)
 * when the change lowers a safeguard and the caller has no step-up. Before the read it takes the
 * advisory lock of the user scope and, for an agent, then of the agent scope (the user level is
 * the agent's fallback), always in that order: a write of either scope that commits meanwhile is
 * waited for and read, never overwritten unjudged.
 */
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

/** The status of a refusal of `runtime.dev_setting_put`, or undefined for any other error. */
function refusalOf(err: unknown): number | undefined {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== REFUSAL_STATE) {
    return undefined;
  }
  return Object.hasOwn(SQL_REFUSALS, err.message) ? SQL_REFUSALS[err.message] : undefined;
}

/** Handle a `PUT`; the agent of an agent target is the caller's by then. */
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

/** Handle `GET` or `PUT` of one target after the flag check. */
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

/**
 * Route a request to the development settings handlers.
 * @param deps - pool, registry Agents client (the agent must be the caller's) and the
 *   NATIVE_DEVELOPMENT flag.
 * @param caller - authenticated caller with its `acr`; the only user whose settings a route may
 *   read or change.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @param catalogue - which keys are on and their scopes; the shipped catalogue by default.
 * @returns the handler promise, or null when the request is not a development settings route.
 */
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

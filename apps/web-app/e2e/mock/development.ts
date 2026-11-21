import {
  DEV_SETTINGS,
  PutDevSettingsBody,
  devSettingLoosens,
  devSettingValue,
  isDevSettingKey,
  onDevSettingKeys,
  type DevSettingKey,
  type DevSettingValue,
  type DevSettingsView,
} from '@magnet/api-contract/dev-settings';
import type { DevStandardsDoc } from '@magnet/api-contract/dev-standards';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  STATUS_BAD_REQUEST,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';

const CONTROL_PATH = '/__mock/development';
const ME_PATH = /^\/v1\/me\/development(\/standards)?$/;
const AGENT_PATH = /^\/v1\/agents\/([^/]+)\/development(\/standards)?$/;
const STATUS_FORBIDDEN = 403;
const STATUS_UNPROCESSABLE = 422;
/** The ULID of platform-api (services/platform-api/src/paging.ts), an agent id's shape. */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Owner key of the user's own values; no agent id starts with an at sign. */
const USER_OWNER = '@user';
const ControlBody = z.object({ on: z.boolean(), stepUp: z.boolean().optional() });
const USER_TARGET: DevelopmentTarget = { scope: 'user', agentId: '', owner: USER_OWNER };

/** What a development route addresses: the user, or one agent, and settings or standards. */
export interface DevelopmentTarget {
  scope: 'user' | 'agent';
  agentId: string;
  /** Key of this target's values and document in the state. */
  owner: string;
}

interface State {
  /** False in the default state: every development route answers 404 not_found. */
  on: boolean;
  /** False once the control said the caller has no recent step-up. */
  stepUp: boolean;
  /** Values the user and each agent set, by owner. */
  values: Map<string, Map<DevSettingKey, DevSettingValue>>;
  /** Standards documents of the user and of each agent, by owner. */
  standards: Map<string, DevStandardsDoc>;
}

function initial(on = false, stepUp = true): State {
  return { on, stepUp, values: new Map(), standards: new Map() };
}

let state = initial();

/**
 * Switches the development routes on with a fresh state (no values, no documents), or off.
 * @param on - true to serve the routes; false for a deployment with the feature off.
 * @param stepUp - false when a change that loosens a safeguard must be refused for lack of a step-up.
 */
export function setDevelopment(on: boolean, stepUp = true): void {
  state = initial(on, stepUp);
}

/** Switches the routes off, forgets every value and document and restores the step-up. */
export function resetDevelopment(): void {
  state = initial();
}

/**
 * The standards documents of the user and of each agent, by `owner`.
 * @returns the live map; the standards routes read and change it.
 */
export function standardsDocs(): Map<string, DevStandardsDoc> {
  return state.standards;
}

/**
 * The target a development path names.
 * @param pathname - the request path.
 * @param standards - true for the standards routes, false for the settings routes.
 * @returns the target, or undefined when the path is not one of those routes.
 */
export function developmentTarget(
  pathname: string,
  standards: boolean,
): DevelopmentTarget | undefined {
  const me = ME_PATH.exec(pathname);
  if (me) return (me[1] !== undefined) === standards ? USER_TARGET : undefined;
  const [, id, suffix] = AGENT_PATH.exec(pathname) ?? [];
  if (id === undefined || (suffix !== undefined) !== standards) return undefined;
  const agentId = decodeURIComponent(id);
  return { scope: 'agent', agentId, owner: agentId };
}

/**
 * Answers 404 not_found while the routes are off. Any agent id is served: the mock keeps no
 * registry of the caller's agents here, since reading one would import the mock's api module
 * back into this one.
 * @param res - the response.
 * @returns true when it answered.
 */
export function refuseDevelopment(res: ServerResponse): boolean {
  if (state.on) return false;
  sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  return true;
}

/**
 * Answers 400 invalid_id for an agent path whose id is not a ULID, as platform-api does. Other
 * agent ids pass: see refuseDevelopment.
 * @param res - the response.
 * @param target - the route's target.
 * @returns true when it answered.
 */
export function refuseAgentId(res: ServerResponse, target: DevelopmentTarget): boolean {
  if (target.scope === 'user' || ULID.test(target.agentId)) return false;
  sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_id', message: 'invalid id' });
  return true;
}

/**
 * Reads a request body as JSON.
 * @param req - the request.
 * @returns the value, or undefined when the body is not JSON.
 */
export async function readJson(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse(await readBody(req)) as unknown;
  } catch {
    return undefined;
  }
}

function ownValues(owner: string): Map<DevSettingKey, DevSettingValue> {
  const own = state.values.get(owner) ?? new Map<DevSettingKey, DevSettingValue>();
  state.values.set(owner, own);
  return own;
}

/** The value in effect for the target: the agent's own, else the user's, else the default. */
function effective(
  target: DevelopmentTarget,
  key: DevSettingKey,
): NonNullable<DevSettingsView['values'][DevSettingKey]> {
  const agent = target.scope === 'agent' ? ownValues(target.owner).get(key) : undefined;
  if (agent !== undefined) return { value: agent, source: 'agent' };
  const mine = ownValues(USER_OWNER).get(key);
  if (mine !== undefined) return { value: mine, source: 'user' };
  return { value: DEV_SETTINGS[key].default, source: 'default' };
}

function view(target: DevelopmentTarget): DevSettingsView {
  const entries = onDevSettingKeys().map((key) => [key, effective(target, key)]);
  return { values: Object.fromEntries(entries) as DevSettingsView['values'] };
}

interface Refusal {
  status: number;
  code: string;
  message: string;
}

type Checked = { refusal: Refusal } | { body: PutDevSettingsBody };

const refusal = (status: number, code: string, message: string): Checked => ({
  refusal: { status, code, message },
});

/** The key names a raw body sets or clears, whatever else is wrong with it. */
function namedKeys(raw: unknown): string[] {
  const body = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const set = typeof body.set === 'object' && body.set !== null ? Object.keys(body.set) : [];
  const clear = Array.isArray(body.clear) ? body.clear : [];
  return [...set, ...clear.filter((name): name is string => typeof name === 'string')];
}

/** The README's refusals before any write, in its order: unknown, invalid body, scope, value. */
function check(target: DevelopmentTarget, raw: unknown): Checked {
  const names = namedKeys(raw);
  const unknown = names.find((name) => !isDevSettingKey(name) || !DEV_SETTINGS[name].on);
  if (unknown !== undefined) return refusal(STATUS_UNPROCESSABLE, 'setting_unknown', unknown);
  const parsed = PutDevSettingsBody.safeParse(raw);
  if (!parsed.success) return refusal(STATUS_BAD_REQUEST, 'invalid_body', 'invalid body');
  const scope = names.find((n) => !DEV_SETTINGS[n as DevSettingKey].scopes.includes(target.scope));
  if (scope !== undefined) return refusal(STATUS_UNPROCESSABLE, 'setting_scope', scope);
  const bad = Object.entries(parsed.data.set ?? {}).find(
    ([key, value]) => !devSettingValue(key as DevSettingKey).safeParse(value).success,
  );
  if (bad) return refusal(STATUS_UNPROCESSABLE, 'setting_invalid', bad[0]);
  return { body: parsed.data };
}

const firstDefined = <T>(a: T | undefined, b: T | undefined): T | undefined =>
  a !== undefined ? a : b;

/** The first key of the write whose change loosens the value in effect, if any. */
function loosened(target: DevelopmentTarget, body: PutDevSettingsBody): string | undefined {
  const mine = ownValues(USER_OWNER);
  const own = ownValues(target.owner);
  const fallback = (key: DevSettingKey) => (target.scope === 'agent' ? mine.get(key) : undefined);
  const changes: [DevSettingKey, DevSettingValue | undefined][] = [
    ...(Object.entries(body.set ?? {}) as [DevSettingKey, DevSettingValue][]),
    ...(body.clear ?? []).map((key): [DevSettingKey, undefined] => [key, undefined]),
  ];
  return changes.find(([key, next]) => {
    const before =
      target.scope === 'agent' ? firstDefined(own.get(key), mine.get(key)) : mine.get(key);
    return devSettingLoosens(key, before, firstDefined(next, fallback(key)));
  })?.[0];
}

function apply(target: DevelopmentTarget, body: PutDevSettingsBody): void {
  const own = ownValues(target.owner);
  for (const [key, value] of Object.entries(body.set ?? {})) {
    own.set(key as DevSettingKey, value as DevSettingValue);
  }
  for (const key of body.clear ?? []) own.delete(key);
}

async function put(req: IncomingMessage, res: ServerResponse, target: DevelopmentTarget) {
  const checked = check(target, await readJson(req));
  if ('refusal' in checked) {
    const { status, code, message } = checked.refusal;
    return sendJson(res, status, { code, message });
  }
  const key = state.stepUp ? undefined : loosened(target, checked.body);
  if (key !== undefined) {
    return sendJson(res, STATUS_FORBIDDEN, { code: 'step_up_required', message: key });
  }
  apply(target, checked.body);
  sendJson(res, STATUS_OK, view(target));
}

/**
 * Serves GET and PUT /v1/me/development and /v1/agents/:id/development like platform-api (see
 * services/platform-api/README.md): GET answers the DevSettingsView of the keys that are on (the
 * agent's value, else the user's, else the catalogue default, each with its source); PUT takes
 * PutDevSettingsBody and refuses with 422 setting_unknown, 400 invalid_body, 422 setting_scope,
 * 422 setting_invalid, then 403 step_up_required for a loosening change while the control said
 * stepUp false; a refused PUT changes nothing. A non-ULID agent id is 400 invalid_id. Every route
 * answers 404 not_found while off.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the development settings.
 */
export const handleDevelopment: Handler = (req, res, url) => {
  const target = developmentTarget(url.pathname, false);
  if (!target || (req.method !== 'GET' && req.method !== 'PUT')) return false;
  if (refuseDevelopment(res) || refuseAgentId(res, target)) return true;
  if (req.method === 'GET') sendJson(res, STATUS_OK, view(target));
  else void put(req, res, target);
  return true;
};

async function control(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = ControlBody.safeParse(await readJson(req));
  if (!body.success) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  setDevelopment(body.data.on, body.data.stepUp ?? true);
  res.writeHead(STATUS_NO_CONTENT).end();
}

/**
 * Test-only route: POST /__mock/development with { on: boolean, stepUp?: boolean } switches the
 * development routes on (a fresh state; stepUp false refuses a loosening change with 403
 * step_up_required) or off. Answers 204.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the control.
 */
export const handleDevelopmentControl: Handler = (req, res, url) => {
  if (url.pathname !== CONTROL_PATH || req.method !== 'POST') return false;
  void control(req, res);
  return true;
};

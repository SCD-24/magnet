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
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const USER_OWNER = '@user';
const ControlBody = z.object({ on: z.boolean(), stepUp: z.boolean().optional() });
const USER_TARGET: DevelopmentTarget = { scope: 'user', agentId: '', owner: USER_OWNER };

export interface DevelopmentTarget {
  scope: 'user' | 'agent';
  agentId: string;
  owner: string;
}

interface State {
  on: boolean;
  stepUp: boolean;
  values: Map<string, Map<DevSettingKey, DevSettingValue>>;
  standards: Map<string, DevStandardsDoc>;
}

function initial(on = false, stepUp = true): State {
  return { on, stepUp, values: new Map(), standards: new Map() };
}

let state = initial();

export function setDevelopment(on: boolean, stepUp = true): void {
  state = initial(on, stepUp);
}

export function resetDevelopment(): void {
  state = initial();
}

export function standardsDocs(): Map<string, DevStandardsDoc> {
  return state.standards;
}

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

export function refuseDevelopment(res: ServerResponse): boolean {
  if (state.on) return false;
  sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  return true;
}

export function refuseAgentId(res: ServerResponse, target: DevelopmentTarget): boolean {
  if (target.scope === 'user' || ULID.test(target.agentId)) return false;
  sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_id', message: 'invalid id' });
  return true;
}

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

function namedKeys(raw: unknown): string[] {
  const body = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const set = typeof body.set === 'object' && body.set !== null ? Object.keys(body.set) : [];
  const clear = Array.isArray(body.clear) ? body.clear : [];
  return [...set, ...clear.filter((name): name is string => typeof name === 'string')];
}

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

export const handleDevelopmentControl: Handler = (req, res, url) => {
  if (url.pathname !== CONTROL_PATH || req.method !== 'POST') return false;
  void control(req, res);
  return true;
};

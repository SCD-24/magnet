import type { IncomingMessage, ServerResponse } from 'node:http';
import { consumeTarget, type RoutineTarget } from './faults.js';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_CREATED,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { fixtureId } from './ids.js';
import { ROUTINE_LIMIT, full, seeded, type Stored } from './routineSeed.js';

const AGENT_ROUTINES = /^\/v1\/agents\/([^/]+)\/routines$/;
const ROUTINE = /^\/v1\/routines\/([^/]+)$/;
const ROUTINE_RUNS = /^\/v1\/routines\/([^/]+)\/runs$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

const DELIVERIES = ['chat', 'room', 'runs'];
const ROOM_REJECTED = 'The agent is not a member of this room.';

/** Gives stored routines the default delivery: the agent's chat. */
function withDelivery(entries: Stored[]): Stored[] {
  for (const { routine } of entries) {
    routine.delivery ??= 'chat';
    routine.delivery_room_id ??= null;
  }
  return entries;
}

let store = withDelivery(seeded());
/** Room the next saves reject with a 400 on `delivery_room_id`, as the Platform does. */
let rejectedRoom: string | null = null;

/** Restores the seeded routines. */
export function resetRoutines(): void {
  store = withDelivery(seeded());
  rejectedRoom = null;
}

function limitOf(url: URL): number {
  const asked = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT);
  return Number.isInteger(asked) && asked > 0 ? Math.min(asked, MAX_LIMIT) : DEFAULT_LIMIT;
}

function page<T>(items: T[], url: URL): { items: T[]; nextAfter: string | null } {
  const start = Number(url.searchParams.get('after') ?? 0) || 0;
  const end = start + limitOf(url);
  return { items: items.slice(start, end), nextAfter: end < items.length ? String(end) : null };
}

/** Answers per the fault configured for `target`; `proceed(conflict)` produces the normal reply. */
function gated(res: ServerResponse, target: RoutineTarget, proceed: (c: boolean) => void): void {
  const fault = consumeTarget(target);
  if (fault === 'conflict') proceed(true);
  else if (fault && 'status' in fault) sendJson(res, fault.status, fault.body);
  else if (fault) setTimeout(() => proceed(false), fault.delayMs);
  else proceed(false);
}

function find(id: string): Stored | undefined {
  return store.find((entry) => entry.routine.id === id);
}

function notFound(res: ServerResponse): void {
  sendJson(res, STATUS_NOT_FOUND, { code: 'not_found', message: 'routine not found' });
}

function list(res: ServerResponse, url: URL, agentId: string): void {
  gated(res, 'routines', () => {
    const mine = store.filter((entry) => entry.routine.agent_id === agentId);
    const { items, nextAfter } = page(mine, url);
    sendJson(res, STATUS_OK, { routines: items.map((entry) => entry.routine), nextAfter });
  });
}

function runs(res: ServerResponse, url: URL, id: string): void {
  gated(res, 'routine-runs', () => {
    const entry = find(id);
    if (!entry) return notFound(res);
    const { items, nextAfter } = page(entry.runs, url);
    sendJson(res, STATUS_OK, { runs: items, nextAfter });
  });
}

function apply(entry: Stored, enabled: boolean): void {
  const { routine } = entry;
  routine.enabled = enabled;
  routine.version += 1;
  routine.updated_at = new Date().toISOString();
  routine.next_fire_at = enabled ? entry.nextFire : null;
}

interface PatchBody {
  enabled?: boolean;
  name?: string;
  prompt?: string;
  cron?: string;
  timezone?: string;
  delivery?: string;
  delivery_room_id?: string | null;
  expected_version: number;
}

const EDITABLE = ['name', 'prompt', 'cron', 'timezone'] as const;

interface Delivery {
  delivery?: unknown;
  delivery_room_id?: unknown;
}

/** True when the delivery fields are absent or valid: `room` needs a room id. */
function deliveryOk(body: Delivery): boolean {
  const { delivery, delivery_room_id: room } = body;
  if (delivery === undefined) return room === undefined || room === null;
  if (typeof delivery !== 'string' || !DELIVERIES.includes(delivery)) return false;
  if (delivery === 'room') return typeof room === 'string' && room !== '';
  return room === undefined || room === null;
}

/** Answers 400 when the body sends results to the rejected room; true when it did. */
function roomRejected(res: ServerResponse, body: Delivery): boolean {
  if (rejectedRoom === null || body.delivery_room_id !== rejectedRoom) return false;
  const fields = { delivery_room_id: [ROOM_REJECTED] };
  sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request', message: ROOM_REJECTED, fields });
  return true;
}
const DEFAULT_NEXT_FIRE = '2026-03-05T09:00:00.000Z';

function parsePatch(raw: string): PatchBody | undefined {
  try {
    const body = JSON.parse(raw) as Partial<PatchBody>;
    const enabledOk = body.enabled === undefined || typeof body.enabled === 'boolean';
    const textOk = EDITABLE.every(
      (key) => body[key] === undefined || typeof body[key] === 'string',
    );
    const versioned = typeof body.expected_version === 'number';
    const valid = enabledOk && textOk && versioned && deliveryOk(body);
    return valid ? (body as PatchBody) : undefined;
  } catch {
    return undefined;
  }
}

function applyPatch(res: ServerResponse, entry: Stored, body: PatchBody, conflict: boolean): void {
  // A forced conflict models another writer saving first: the version moves on.
  if (conflict) apply(entry, entry.routine.enabled);
  if (body.expected_version !== entry.routine.version) {
    const message = 'routine was changed by someone else';
    sendJson(res, STATUS_CONFLICT, { code: 'version_conflict', message });
    return;
  }
  if (roomRejected(res, body)) return;
  for (const key of EDITABLE) {
    if (body[key] !== undefined) entry.routine[key] = body[key];
  }
  if (body.delivery !== undefined) {
    entry.routine.delivery = body.delivery;
    entry.routine.delivery_room_id = body.delivery_room_id ?? null;
  }
  apply(entry, body.enabled ?? entry.routine.enabled);
  sendJson(res, STATUS_OK, entry.routine);
}

interface CreateBody {
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  delivery: string;
  delivery_room_id: string | null;
}

function parseCreate(raw: string): CreateBody | undefined {
  try {
    const body = JSON.parse(raw) as Partial<CreateBody> & { kind?: unknown };
    const text = [body.name, body.prompt, body.cron, body.timezone].every(
      (value) => typeof value === 'string' && value !== '',
    );
    const valid = text && body.kind === 'schedule' && typeof body.enabled === 'boolean';
    if (!valid || !deliveryOk(body)) return undefined;
    const delivery = { delivery: body.delivery ?? 'chat', delivery_room_id: null };
    return { ...delivery, ...body } as CreateBody;
  } catch {
    return undefined;
  }
}

let createdCount = 0;
const CREATED_ID_BASE = 1000;

function created(body: CreateBody, agentId: string): Stored {
  const now = new Date().toISOString();
  createdCount += 1;
  const routine = {
    id: fixtureId('routine', CREATED_ID_BASE + createdCount),
    agent_id: agentId,
    kind: 'schedule',
    event_filter: null,
    created_at: now,
    updated_at: now,
    version: 1,
    next_fire_at: body.enabled ? DEFAULT_NEXT_FIRE : null,
    ...body,
  };
  return { routine, nextFire: DEFAULT_NEXT_FIRE, runs: [] };
}

async function create(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> {
  const raw = await readBody(req);
  gated(res, 'routine-create', () => {
    const body = parseCreate(raw);
    if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    if (roomRejected(res, body)) return;
    if (store.length >= ROUTINE_LIMIT) {
      const message = 'routine limit reached';
      return sendJson(res, STATUS_CONFLICT, { code: 'routine_limit', message });
    }
    const entry = created(body, agentId);
    store = [entry, ...store];
    sendJson(res, STATUS_CREATED, entry.routine);
  });
}

async function patch(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const raw = await readBody(req);
  gated(res, 'routine-patch', (conflict) => {
    const entry = find(id);
    const body = parsePatch(raw);
    if (!entry) notFound(res);
    else if (!body) sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    else applyPatch(res, entry, body, conflict);
  });
}

function remove(res: ServerResponse, id: string): void {
  gated(res, 'routine-delete', () => {
    if (!find(id)) return notFound(res);
    store = store.filter((entry) => entry.routine.id !== id);
    res.writeHead(STATUS_NO_CONTENT).end();
  });
}

function arg(hit: RegExpExecArray | null): string {
  return decodeURIComponent(hit?.[1] ?? '');
}

function route(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const { pathname } = url;
  const agent = AGENT_ROUTINES.exec(pathname);
  const history = ROUTINE_RUNS.exec(pathname);
  const one = ROUTINE.exec(pathname);
  if (agent && req.method === 'GET') list(res, url, arg(agent));
  else if (agent && req.method === 'POST') void create(req, res, arg(agent));
  else if (history && req.method === 'GET') runs(res, url, arg(history));
  else if (one && req.method === 'PATCH') void patch(req, res, arg(one));
  else if (one && req.method === 'DELETE') remove(res, arg(one));
  else return false;
  return true;
}

/**
 * Serves the routines routes from memory: list per agent, PATCH enabled with expected_version
 * (409 version_conflict when stale), DELETE and paged run history. Requests are already
 * authenticated by the caller.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to routines.
 */
export const handleRoutines: Handler = (req, res, url) => route(req, res, url);

interface ControlBody {
  routines?: string;
  external?: { name?: string; enabled?: boolean };
  rejectRoom?: string;
}

function applyControl(body: ControlBody): void {
  if (body.routines === 'empty') store = [];
  else if (body.routines === 'default') store = withDelivery(seeded());
  else if (body.routines === 'full') store = withDelivery(full());
  else if (body.routines !== undefined) throw new Error('unknown routines seed');
  if (typeof body.rejectRoom === 'string') rejectedRoom = body.rejectRoom;
  const { external } = body;
  if (!external) return;
  const entry = store.find((e) => e.routine.name === external.name);
  if (!entry || typeof external.enabled !== 'boolean') throw new Error('unknown routine');
  apply(entry, external.enabled);
}

async function control(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    applyControl(JSON.parse((await readBody(req)) || '{}') as ControlBody);
    res.writeHead(STATUS_NO_CONTENT).end();
  } catch {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  }
}

/**
 * Test-only route: POST /__mock/routines with { routines: 'empty' | 'default' | 'full' } replaces the
 * routine list, { external: { name, enabled } } changes a routine out-of-band (bumping its
 * version), as another client would, and { rejectRoom: id } makes saves that send results to that
 * room answer 400 on `delivery_room_id`, as when the agent left it.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the control.
 */
export const handleRoutinesControl: Handler = (req, res, url) => {
  if (req.method !== 'POST' || url.pathname !== '/__mock/routines') return false;
  void control(req, res);
  return true;
};

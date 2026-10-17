import type { IncomingMessage, ServerResponse } from 'node:http';
import { consumeTarget, type RoutineTarget } from './faults.js';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { AGENT_A_ID, FIXED_TIME, fixtureId } from './ids.js';

const AGENT_ROUTINES = /^\/v1\/agents\/([^/]+)\/routines$/;
const ROUTINE = /^\/v1\/routines\/([^/]+)$/;
const ROUTINE_RUNS = /^\/v1\/routines\/([^/]+)\/runs$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const RUN_HOUR_UTC = 9;
const LONG_HISTORY = 25;
const SKIPPED_INDEX = 1;
const CREATED_AT = '2026-02-01T08:00:00.000Z';

interface Run {
  task_id: string | null;
  status: string | null;
  started_at: string;
  finished_at: string | null;
  skipped: boolean;
  reason: string | null;
  thread_id: string | null;
}

interface Stored {
  routine: Record<string, unknown> & { id: string; enabled: boolean; version: number };
  /** Next fire reported while the routine is enabled. */
  nextFire: string | null;
  runs: Run[];
}

interface Spec {
  n: number;
  name: string;
  kind: 'schedule' | 'event';
  cron: string | null;
  timezone: string;
  enabled: boolean;
  nextFire: string | null;
  runs: Run[];
}

function pastRun(index: number, status: string): Run {
  const started = new Date(Date.parse(FIXED_TIME) - (index + 1) * DAY_MS);
  started.setUTCHours(RUN_HOUR_UTC, 0, 0, 0);
  return {
    task_id: `task-${String(index)}`,
    status,
    started_at: started.toISOString(),
    finished_at: new Date(started.getTime() + MINUTE_MS).toISOString(),
    skipped: false,
    reason: null,
    thread_id: `thread-run-${String(index)}`,
  };
}

function skippedRun(index: number): Run {
  const run = pastRun(index, '');
  return {
    ...run,
    task_id: null,
    status: null,
    finished_at: null,
    skipped: true,
    reason: 'overlap',
    thread_id: null,
  };
}

function longHistory(): Run[] {
  return Array.from({ length: LONG_HISTORY }, (_, i) => {
    if (i === SKIPPED_INDEX) return skippedRun(i);
    return pastRun(i, i === 0 ? 'running' : 'completed');
  });
}

function build(spec: Spec): Stored {
  const { n, nextFire, runs, ...rest } = spec;
  const routine = {
    id: fixtureId('routine', n),
    agent_id: AGENT_A_ID,
    event_filter: spec.kind === 'event' ? { type: 'github.pull_request' } : null,
    prompt: `Run ${spec.name}`,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    version: 1,
    next_fire_at: spec.enabled ? nextFire : null,
    ...rest,
  };
  return { routine, nextFire, runs };
}

const SCHEDULE = { kind: 'schedule', enabled: true } as const;

function daily(): Stored {
  return build({
    ...SCHEDULE,
    n: 1,
    name: 'Morning digest',
    cron: '0 9 * * *',
    timezone: 'Europe/London',
    nextFire: '2026-03-05T09:00:00.000Z',
    runs: longHistory(),
  });
}

function weekdays(): Stored {
  return build({
    ...SCHEDULE,
    n: 2,
    name: 'Standup prep',
    cron: '30 8 * * 1-5',
    timezone: 'America/New_York',
    nextFire: '2026-03-05T13:30:00.000Z',
    runs: [pastRun(0, 'completed'), pastRun(1, 'failed')],
  });
}

function onEvent(): Stored {
  return build({
    n: 3,
    name: 'Triage new PRs',
    kind: 'event',
    cron: null,
    timezone: 'UTC',
    enabled: true,
    nextFire: null,
    runs: [pastRun(0, 'completed')],
  });
}

function paused(): Stored {
  return build({
    ...SCHEDULE,
    n: 4,
    name: 'Inbox sweep',
    enabled: false,
    cron: '0 */2 * * *',
    timezone: 'UTC',
    nextFire: '2026-03-04T10:00:00.000Z',
    runs: [],
  });
}

const seeded = (): Stored[] => [daily(), weekdays(), onEvent(), paused()];

let store = seeded();

/** Restores the seeded routines. */
export function resetRoutines(): void {
  store = seeded();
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
  enabled: boolean;
  expected_version: number;
}

function parsePatch(raw: string): PatchBody | undefined {
  try {
    const body = JSON.parse(raw) as Partial<PatchBody>;
    const valid = typeof body.enabled === 'boolean' && typeof body.expected_version === 'number';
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
  apply(entry, body.enabled);
  sendJson(res, STATUS_OK, entry.routine);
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
}

function applyControl(body: ControlBody): void {
  if (body.routines === 'empty') store = [];
  else if (body.routines === 'default') store = seeded();
  else if (body.routines !== undefined) throw new Error('unknown routines seed');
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
 * Test-only route: POST /__mock/routines with { routines: 'empty' | 'default' } replaces the
 * routine list, and { external: { name, enabled } } changes a routine out-of-band (bumping its
 * version), as another client would.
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

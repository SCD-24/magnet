import { STATUS_BAD_REQUEST, STATUS_NO_CONTENT, readBody, sendJson, type Handler } from './http.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parsePlansBody, seedPlanDevelopment } from './planDevSeed.js';
import { resetPlans, seedPlans } from './plans.js';

/** Fault targets of the routines routes (any method). */
export type RoutineTarget =
  'routines' | 'routine-create' | 'routine-patch' | 'routine-delete' | 'routine-runs';
type Target = 'agents' | 'agent-profile' | 'events' | 'room-member' | RoutineTarget;
/** 'conflict' (routine-patch and agent-profile only) answers one 409 version_conflict; 'unauthorized' answers 401. */
type Mode = 'ok' | 'fail-once' | 'fail' | 'delay' | 'conflict' | 'unauthorized';
type Fault = { mode: Mode; ms: number };

/** Result of consuming a fault: a failure response or a delay before the normal body. */
export type FaultResult = { status: number; body: unknown } | { delayMs: number };

/** Path of a thread's event history. */
export const THREAD_EVENTS = /^\/v1\/threads\/([^/]+)\/events$/;

const STATUS_INTERNAL = 500;
const DEFAULT_DELAY_MS = 1500;
const STATUS_UNAUTHORIZED_FAULT = 401;
const TARGETS: readonly string[] = [
  'agents',
  'agent-profile',
  'events',
  'room-member',
  'routines',
  'routine-create',
  'routine-patch',
  'routine-delete',
  'routine-runs',
];
const MODES: readonly string[] = ['ok', 'fail-once', 'fail', 'delay', 'conflict', 'unauthorized'];

const faults = new Map<Target, Fault>();

/** Clears every injected fault. */
export function resetFaults(): void {
  faults.clear();
}

function targetOf(pathname: string): Target | undefined {
  if (pathname === '/v1/agents') return 'agents';
  return THREAD_EVENTS.test(pathname) ? 'events' : undefined;
}

/**
 * Applies the fault configured for a GET path, if any.
 * @param pathname - request path.
 * @returns a failure response, a delay, or undefined when the route is healthy.
 */
export function consumeFault(pathname: string): FaultResult | undefined {
  const target = targetOf(pathname);
  const result = target ? consumeTarget(target) : undefined;
  return result === 'conflict' ? undefined : result;
}

/**
 * Applies the fault configured for a target, if any.
 * @param target - the fault target.
 * @returns a failure response, a delay, 'conflict' (consumed once) or undefined when healthy.
 */
export function consumeTarget(target: Target): FaultResult | 'conflict' | undefined {
  const fault = faults.get(target);
  if (!fault || fault.mode === 'ok') return undefined;
  if (fault.mode === 'delay') return { delayMs: fault.ms };
  if (fault.mode === 'conflict') {
    faults.delete(target);
    return 'conflict';
  }
  if (fault.mode === 'unauthorized') {
    return { status: STATUS_UNAUTHORIZED_FAULT, body: { code: 'unauthorized' } };
  }
  if (fault.mode === 'fail-once') faults.delete(target);
  return { status: STATUS_INTERNAL, body: { code: 'internal' } };
}

function parse(raw: string): { target: Target; fault: Fault } | undefined {
  try {
    const data = JSON.parse(raw) as { target?: unknown; mode?: unknown; ms?: unknown };
    const { target, mode, ms } = data;
    if (typeof target !== 'string' || !TARGETS.includes(target)) return undefined;
    if (typeof mode !== 'string' || !MODES.includes(mode)) return undefined;
    if (ms !== undefined && typeof ms !== 'number') return undefined;
    return { target: target as Target, fault: { mode: mode as Mode, ms: ms ?? DEFAULT_DELAY_MS } };
  } catch {
    return undefined;
  }
}

async function setFault(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = parse(await readBody(req));
  if (!parsed) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    return;
  }
  faults.set(parsed.target, parsed.fault);
  res.writeHead(STATUS_NO_CONTENT).end();
}

async function setPlans(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readBody(req));
  } catch {
    raw = undefined;
  }
  const body = parsePlansBody(raw);
  if (!body) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    return;
  }
  resetPlans();
  if (body.plans === 'seeded') {
    seedPlans();
    seedPlanDevelopment(body);
  }
  res.writeHead(STATUS_NO_CONTENT).end();
}

/**
 * Test-only route: POST /__mock/fault with { target: 'agents' | 'agent-profile' | 'events' | 'room-member' | 'routines' |
 * 'routine-create' | 'routine-patch' | 'routine-delete' | 'routine-runs', mode, ms? } injects a failure or delay into
 * the matching route (mode 'conflict' answers one 409 on routine-patch, or one 409 member_limit on
 * room-member; 'unauthorized' a 401). 'room-member' covers PUT/DELETE /v1/rooms/:id/members/:agentId.
 * POST /__mock/plans with { plans: 'seeded' | 'none' } replaces the Plan view's plans with the two
 * seeded plans of agent A (see plans.ts) or with none; POST /__mock/reset also leaves none. Beside
 * 'seeded' it takes standards: 'pending' (the open plan's repository standards file waits) and
 * health: 'listed' (its checks carry test health), see planDevSeed.ts.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to fault control.
 */
export const handleFaultControl: Handler = (req, res, url) => {
  if (req.method !== 'POST') return false;
  if (url.pathname === '/__mock/plans') {
    void setPlans(req, res);
    return true;
  }
  if (url.pathname !== '/__mock/fault') return false;
  void setFault(req, res);
  return true;
};

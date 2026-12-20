import { STATUS_BAD_REQUEST, STATUS_NO_CONTENT, readBody, sendJson, type Handler } from './http.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parsePlansBody, seedPlanDevelopment } from './planDevSeed.js';
import { resetPlans, seedPlans } from './plans.js';

export type RoutineTarget =
  'routines' | 'routine-create' | 'routine-patch' | 'routine-delete' | 'routine-runs';
type Target = 'agents' | 'agent-profile' | 'events' | 'room-member' | RoutineTarget;
type Mode = 'ok' | 'fail-once' | 'fail' | 'delay' | 'conflict' | 'unauthorized';
type Fault = { mode: Mode; ms: number };

export type FaultResult = { status: number; body: unknown } | { delayMs: number };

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

export function resetFaults(): void {
  faults.clear();
}

function targetOf(pathname: string): Target | undefined {
  if (pathname === '/v1/agents') return 'agents';
  return THREAD_EVENTS.test(pathname) ? 'events' : undefined;
}

export function consumeFault(pathname: string): FaultResult | undefined {
  const target = targetOf(pathname);
  const result = target ? consumeTarget(target) : undefined;
  return result === 'conflict' ? undefined : result;
}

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

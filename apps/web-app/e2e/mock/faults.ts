import { STATUS_BAD_REQUEST, STATUS_NO_CONTENT, readBody, sendJson, type Handler } from './http.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

type Target = 'agents' | 'events';
type Mode = 'ok' | 'fail-once' | 'fail' | 'delay';
type Fault = { mode: Mode; ms: number };

/** Result of consuming a fault: a failure response or a delay before the normal body. */
export type FaultResult = { status: number; body: unknown } | { delayMs: number };

/** Path of a thread's event history. */
export const THREAD_EVENTS = /^\/v1\/threads\/([^/]+)\/events$/;

const STATUS_INTERNAL = 500;
const DEFAULT_DELAY_MS = 1500;
const TARGETS: readonly string[] = ['agents', 'events'];
const MODES: readonly string[] = ['ok', 'fail-once', 'fail', 'delay'];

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
  const fault = target && faults.get(target);
  if (!target || !fault || fault.mode === 'ok') return undefined;
  if (fault.mode === 'delay') return { delayMs: fault.ms };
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

/**
 * Test-only route: POST /__mock/fault with { target: 'agents' | 'events', mode, ms? } injects a
 * failure or delay into the matching GET route.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to fault control.
 */
export const handleFaultControl: Handler = (req, res, url) => {
  if (req.method !== 'POST' || url.pathname !== '/__mock/fault') return false;
  void setFault(req, res);
  return true;
};

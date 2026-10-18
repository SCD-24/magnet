import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';

const STATUS_FIELD = /^\/v1\/agents\/([^/]+)\/computer$/;
const TICKET_FIELD = /^\/v1\/agents\/([^/]+)\/computer\/view-ticket$/;
const CONTROL_FIELD = /^\/v1\/agents\/([^/]+)\/computer\/control$/;
const IDLE_SECONDS = 300;
const MS_PER_SECOND = 1000;
const DEFAULT_WAKE_MS = 400;
const STATES = ['asleep', 'waking', 'agent', 'user', 'offline'] as const;
const TICKET_TTL_SECONDS = 60;

type State = (typeof STATES)[number];

interface Computer {
  state: State;
  /** How long a wake takes before the computer runs. */
  wakeMs: number;
  /** Reads of the status route (never wakes anything). */
  statusReads: number;
  /** View tickets issued. */
  tickets: number;
  /** Status the status route fails with, or 0 for none. */
  statusFailure: number;
  /** When true the ticket route answers 409 computer_not_ready. */
  ticketRefused: boolean;
  /** Version of the input lock; bumped on every change. */
  lockVersion: number;
  /** True while the agent has asked the user for control. */
  controlRequested: boolean;
  /** Status the control route fails with, or 0 for none. */
  controlFailure: number;
  /** When true the next control request loses to another tab that took the lock first. */
  nextControlConflict: boolean;
  /** Bodies the control route received, in order. */
  controlPosts: { action: string; lock_version: number }[];
}

function initial(): Computer {
  return {
    state: 'asleep',
    wakeMs: DEFAULT_WAKE_MS,
    statusReads: 0,
    tickets: 0,
    statusFailure: 0,
    ticketRefused: false,
    lockVersion: 1,
    controlRequested: false,
    controlFailure: 0,
    nextControlConflict: false,
    controlPosts: [],
  };
}

let computer = initial();
let wakeTimer: ReturnType<typeof setTimeout> | undefined;

/** Puts the computer back to asleep with no counters. */
export function resetComputer(): void {
  clearTimeout(wakeTimer);
  computer = initial();
}

function status(res: ServerResponse): void {
  computer.statusReads += 1;
  if (computer.statusFailure) {
    sendJson(res, computer.statusFailure, { code: 'computer_unavailable' });
    return;
  }
  const waking = computer.state === 'waking';
  sendJson(res, STATUS_OK, {
    state: computer.state,
    eta_seconds: waking ? 1 : 0,
    lock_version: computer.lockVersion,
    ...(computer.state === 'agent' ? { control_requested: computer.controlRequested } : {}),
  });
}

function lockBody(expiresAt = 0) {
  return {
    lock: computer.state === 'user' ? 'user' : 'agent',
    lock_version: computer.lockVersion,
    control_requested: computer.controlRequested,
    expires_at: expiresAt,
  };
}

function change(to: 'agent' | 'user'): number {
  computer.state = to;
  computer.lockVersion += 1;
  computer.controlRequested = false;
  return to === 'user' ? Math.floor(Date.now() / MS_PER_SECOND) + IDLE_SECONDS : 0;
}

async function control(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as {
    action: string;
    lock_version: number;
  };
  computer.controlPosts.push({ action: body.action, lock_version: body.lock_version });
  if (computer.controlFailure) {
    sendJson(res, computer.controlFailure, { code: 'computer_unavailable' });
    return;
  }
  if (computer.nextControlConflict) {
    computer.nextControlConflict = false;
    change('user');
    sendJson(res, STATUS_CONFLICT, { code: 'lock_conflict', current: lockBody() });
    return;
  }
  if (body.lock_version !== computer.lockVersion) {
    sendJson(res, STATUS_CONFLICT, { code: 'lock_conflict', current: lockBody() });
    return;
  }
  const expiresAt = change(body.action === 'take_over' ? 'user' : 'agent');
  sendJson(res, STATUS_OK, lockBody(expiresAt));
}

function ticket(res: ServerResponse): void {
  if (computer.ticketRefused) {
    sendJson(res, STATUS_CONFLICT, { code: 'computer_not_ready' });
    return;
  }
  computer.tickets += 1;
  const issue = (): void => {
    sendJson(res, STATUS_OK, {
      ticket: `ticket-${String(computer.tickets)}`,
      expires_in: TICKET_TTL_SECONDS,
    });
  };
  if (computer.state !== 'asleep') {
    issue();
    return;
  }
  // Asking for a ticket wakes the computer; it answers once the computer runs.
  computer.state = 'waking';
  wakeTimer = setTimeout(() => {
    computer.state = 'agent';
    issue();
  }, computer.wakeMs);
}

/**
 * Serves the computer status and view-ticket routes of the fixture agent.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the computer API.
 */
export const handleComputer: Handler = (req, res, url) => {
  if (req.method === 'GET' && STATUS_FIELD.test(url.pathname)) status(res);
  else if (req.method === 'POST' && TICKET_FIELD.test(url.pathname)) ticket(res);
  else if (req.method === 'POST' && CONTROL_FIELD.test(url.pathname)) void control(req, res);
  else return false;
  return true;
};

async function configure(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const data = JSON.parse((await readBody(req)) || '{}') as Partial<Computer>;
    if (data.state !== undefined) {
      if (!STATES.includes(data.state)) throw new Error('bad state');
      clearTimeout(wakeTimer);
      computer.state = data.state;
    }
    if (typeof data.wakeMs === 'number') computer.wakeMs = data.wakeMs;
    if (typeof data.statusFailure === 'number') computer.statusFailure = data.statusFailure;
    if (typeof data.ticketRefused === 'boolean') computer.ticketRefused = data.ticketRefused;
    if (typeof data.lockVersion === 'number') computer.lockVersion = data.lockVersion;
    if (typeof data.controlRequested === 'boolean')
      computer.controlRequested = data.controlRequested;
    if (typeof data.controlFailure === 'number') computer.controlFailure = data.controlFailure;
    if (typeof data.nextControlConflict === 'boolean') {
      computer.nextControlConflict = data.nextControlConflict;
    }
    res.writeHead(STATUS_NO_CONTENT).end();
  } catch {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  }
}

/**
 * Test-only route: POST /__mock/computer with { state?, wakeMs?, statusFailure?, ticketRefused? }
 * sets the fixture computer (also lockVersion, controlRequested, controlFailure, nextControlConflict);
 * GET /__mock/computer returns { state, statusReads, tickets, lockVersion, controlPosts }.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the control.
 */
export const handleComputerControl: Handler = (req, res, url) => {
  if (url.pathname !== '/__mock/computer') return false;
  if (req.method === 'GET') {
    const { state, statusReads, tickets, lockVersion, controlPosts } = computer;
    sendJson(res, STATUS_OK, { state, statusReads, tickets, lockVersion, controlPosts });
  } else {
    void configure(req, res);
  }
  return true;
};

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
}

function initial(): Computer {
  return {
    state: 'asleep',
    wakeMs: DEFAULT_WAKE_MS,
    statusReads: 0,
    tickets: 0,
    statusFailure: 0,
    ticketRefused: false,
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
    lock_version: 1,
  });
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
    res.writeHead(STATUS_NO_CONTENT).end();
  } catch {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  }
}

/**
 * Test-only route: POST /__mock/computer with { state?, wakeMs?, statusFailure?, ticketRefused? }
 * sets the fixture computer; GET /__mock/computer returns { state, statusReads, tickets }.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the control.
 */
export const handleComputerControl: Handler = (req, res, url) => {
  if (url.pathname !== '/__mock/computer') return false;
  if (req.method === 'GET') {
    const { state, statusReads, tickets } = computer;
    sendJson(res, STATUS_OK, { state, statusReads, tickets });
  } else {
    void configure(req, res);
  }
  return true;
};

import type { ServerResponse } from 'node:http';
import { addCreated, getCreated } from './created.js';
import { STATUS_OK, sendJson } from './http.js';

/**
 * How the mock creates a new account's first agent:
 * 'off' never does; 'auto' creates the Assistant on the first GET /v1/me, like platform-api;
 * 'failing' fails there and creates it only on POST /v1/agents:bootstrap (the retry).
 */
export type BootstrapMode = 'off' | 'auto' | 'failing';

/** Outcome reported by GET /v1/me and POST /v1/agents:bootstrap. */
export type BootstrapStatus = 'created' | 'done' | 'failed';

/** Handle of the Assistant the mock creates (platform-api uses `<username>-agent`). */
export const ASSISTANT_HANDLE = '@e2e-user-agent';

let mode: BootstrapMode = 'off';
let made = false;

/**
 * Selects how the first agent is created (POST /__mock/seed { agents: 'new' | 'new-failing' }).
 * @param next - the mode.
 */
export function setBootstrapMode(next: BootstrapMode): void {
  mode = next;
}

/** Back to 'off', with no Assistant created. */
export function resetBootstrap(): void {
  mode = 'off';
  made = false;
}

function create(): string {
  made = true;
  return addCreated(ASSISTANT_HANDLE).id;
}

/** True once the account has an agent or the bootstrap already ran for it. */
function settled(): boolean {
  return made || mode === 'off' || getCreated().length > 0;
}

/**
 * Runs the bootstrap a GET /v1/me triggers.
 * @returns the status for the `agentBootstrap` field.
 */
export function bootstrapOnMe(): BootstrapStatus {
  if (settled()) return 'done';
  if (mode === 'failing') return 'failed';
  create();
  return 'created';
}

/**
 * Answers POST /v1/agents:bootstrap: creates the Assistant when the account has none.
 * @param res - the response.
 */
export function handleBootstrap(res: ServerResponse): void {
  if (settled()) {
    sendJson(res, STATUS_OK, { status: 'done', agentId: null });
    return;
  }
  sendJson(res, STATUS_OK, { status: 'created', agentId: create() });
}

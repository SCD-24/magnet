import type { ServerResponse } from 'node:http';
import { addCreated, getCreated } from './created.js';
import { STATUS_OK, sendJson } from './http.js';

export type BootstrapMode = 'off' | 'auto' | 'failing';

export type BootstrapStatus = 'created' | 'done' | 'failed';

export const ASSISTANT_HANDLE = '@e2e-user-agent';

let mode: BootstrapMode = 'off';
let made = false;

export function setBootstrapMode(next: BootstrapMode): void {
  mode = next;
}

export function resetBootstrap(): void {
  mode = 'off';
  made = false;
}

function create(): string {
  made = true;
  return addCreated(ASSISTANT_HANDLE).id;
}

function settled(): boolean {
  return made || mode === 'off' || getCreated().length > 0;
}

export function bootstrapOnMe(): BootstrapStatus {
  if (settled()) return 'done';
  if (mode === 'failing') return 'failed';
  create();
  return 'created';
}

export function handleBootstrap(res: ServerResponse): void {
  if (settled()) {
    sendJson(res, STATUS_OK, { status: 'done', agentId: null });
    return;
  }
  sendJson(res, STATUS_OK, { status: 'created', agentId: create() });
}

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
import { AGENT_A_ID } from './ids.js';

const STATUS_FIELD = /^\/v1\/agents\/([^/]+)\/computer$/;
const TICKET_FIELD = /^\/v1\/agents\/([^/]+)\/computer\/view-ticket$/;
const CONTROL_FIELD = /^\/v1\/agents\/([^/]+)\/computer\/control$/;
const SETTINGS_FIELD = /^\/v1\/agents\/([^/]+)\/computer\/settings$/;
const PACKAGES_FIELD = /^\/v1\/(?:agents\/[^/]+\/)?computer\/packages$/;
const IDLE_SECONDS = 300;
const MS_PER_SECOND = 1000;
const DEFAULT_WAKE_MS = 400;
const STATES = ['asleep', 'waking', 'agent', 'user', 'offline'] as const;
const TICKET_TTL_SECONDS = 60;

type State = (typeof STATES)[number];

interface Computer {
  state: State;
  wakeMs: number;
  statusReads: number;
  tickets: number;
  statusFailure: number;
  vmsAvailable: boolean;
  ticketRefused: boolean;
  lockVersion: number;
  controlRequested: boolean;
  controlFailure: number;
  nextControlConflict: boolean;
  controlPosts: { action: string; lock_version: number }[];
  settings: Record<string, StoredSettings>;
  settingsFailure: number;
  settingsConflict: boolean;
  settingsPuts: Record<string, unknown>[];
}

interface StoredSettings {
  isolated: boolean;
  shared_enabled: boolean;
  root_enabled: boolean;
  version: number;
}

function initial(): Computer {
  return {
    state: 'asleep',
    wakeMs: DEFAULT_WAKE_MS,
    statusReads: 0,
    tickets: 0,
    statusFailure: 0,
    vmsAvailable: true,
    ticketRefused: false,
    lockVersion: 1,
    controlRequested: false,
    controlFailure: 0,
    nextControlConflict: false,
    controlPosts: [],
    settings: {},
    settingsFailure: 0,
    settingsConflict: false,
    settingsPuts: [],
  };
}

let computer = initial();
let wakeTimer: ReturnType<typeof setTimeout> | undefined;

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
  if (!computer.vmsAvailable) {
    sendJson(res, STATUS_OK, {
      state: 'offline',
      eta_seconds: 0,
      lock_version: 0,
      available: false,
    });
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

const SIZE_FIELDS = {
  ...{ vcpus: null, mem_mib: null, workspace_gib: null },
  ...{ default_vcpus: 2, default_mem_mib: 2048, default_workspace_gib: 10 },
  ...{ max_vcpus: 8, max_mem_mib: 16_384, max_workspace_gib: 100 },
  ...{ booted_vcpus: null, booted_mem_mib: null, booted_workspace_gib: null },
  ...{ size_failure_reason: null, programs_running: false, agents_on_vm: 0 },
};

function storedSettings(agentId: string): StoredSettings {
  return (computer.settings[agentId] ??= {
    isolated: false,
    shared_enabled: false,
    root_enabled: false,
    version: 0,
  });
}

type SettingsPut = {
  isolated: boolean;
  shared_enabled: boolean;
  root_enabled?: boolean;
  expected_version: number;
};

function losesSave(stored: StoredSettings, body: SettingsPut): boolean {
  if (computer.settingsConflict) {
    computer.settingsConflict = false;
    stored.version += 1;
    return true;
  }
  return body.expected_version !== stored.version;
}

async function settings(req: IncomingMessage, res: ServerResponse, agentId: string) {
  const stored = storedSettings(agentId);
  if (req.method === 'GET') {
    sendJson(res, STATUS_OK, { ...stored, ...SIZE_FIELDS });
    return;
  }
  const body = JSON.parse((await readBody(req)) || '{}') as SettingsPut;
  computer.settingsPuts.push(body);
  const failure = computer.settingsFailure;
  computer.settingsFailure = 0;
  if (failure) sendJson(res, failure, { code: 'computer_unavailable' });
  else if (losesSave(stored, body)) {
    sendJson(res, STATUS_CONFLICT, {
      code: 'version_conflict',
      settings: { ...stored, ...SIZE_FIELDS },
    });
  } else {
    stored.isolated = body.isolated;
    stored.shared_enabled = body.shared_enabled;
    if (body.root_enabled !== undefined) stored.root_enabled = body.root_enabled;
    stored.version += 1;
    sendJson(res, STATUS_OK, { ...stored, ...SIZE_FIELDS, applies_on_next_wake: true });
  }
}

const PACKAGES = {
  approved: [
    { name: 'jq', approvedAt: '2026-11-01T09:00:00Z', source: 'apt' },
    { name: 'ripgrep', approvedAt: '2026-11-03T14:30:00Z', source: 'apt' },
    { name: 'mytool', approvedAt: '2026-11-05T11:15:00Z', source: 'local' },
  ],
  offer: null,
  autoReinstall: true,
};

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
  computer.state = 'waking';
  wakeTimer = setTimeout(() => {
    computer.state = 'agent';
    issue();
  }, computer.wakeMs);
}

export const handleComputer: Handler = (req, res, url) => {
  if (req.method === 'GET' && STATUS_FIELD.test(url.pathname)) status(res);
  else if (req.method === 'POST' && TICKET_FIELD.test(url.pathname)) ticket(res);
  else if (req.method === 'POST' && CONTROL_FIELD.test(url.pathname)) void control(req, res);
  else if (req.method === 'GET' && PACKAGES_FIELD.test(url.pathname)) {
    sendJson(res, STATUS_OK, { ...PACKAGES, shared: url.pathname === '/v1/computer/packages' });
  } else if (SETTINGS_FIELD.test(url.pathname) && (req.method === 'GET' || req.method === 'PUT')) {
    const agentId = decodeURIComponent(SETTINGS_FIELD.exec(url.pathname)?.[1] ?? '');
    void settings(req, res, agentId);
  } else return false;
  return true;
};

const NUMBER_FIELDS = [
  'wakeMs',
  'statusFailure',
  'lockVersion',
  'controlFailure',
  'settingsFailure',
] as const;
const FLAG_FIELDS = [
  'vmsAvailable',
  'ticketRefused',
  'controlRequested',
  'nextControlConflict',
  'settingsConflict',
] as const;

function storeSettings(data: Partial<Computer>): void {
  const { settings: stored, agentId = AGENT_A_ID } = data as {
    settings?: Partial<StoredSettings>;
    agentId?: string;
  };
  if (stored) Object.assign(storedSettings(agentId), stored);
}

async function configure(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const data = JSON.parse((await readBody(req)) || '{}') as Partial<Computer>;
    if (data.state !== undefined) {
      if (!STATES.includes(data.state)) throw new Error('bad state');
      clearTimeout(wakeTimer);
      computer.state = data.state;
    }
    for (const key of NUMBER_FIELDS) {
      const value = data[key];
      if (typeof value === 'number') computer[key] = value;
    }
    for (const key of FLAG_FIELDS) {
      const value = data[key];
      if (typeof value === 'boolean') computer[key] = value;
    }
    storeSettings(data);
    res.writeHead(STATUS_NO_CONTENT).end();
  } catch {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  }
}

export const handleComputerControl: Handler = (req, res, url) => {
  if (url.pathname !== '/__mock/computer') return false;
  if (req.method === 'GET') {
    const { state, statusReads, tickets, lockVersion, controlPosts, settingsPuts } = computer;
    sendJson(res, STATUS_OK, {
      state,
      statusReads,
      tickets,
      lockVersion,
      controlPosts,
      settingsPuts,
      settings: computer.settings,
    });
  } else {
    void configure(req, res);
  }
  return true;
};

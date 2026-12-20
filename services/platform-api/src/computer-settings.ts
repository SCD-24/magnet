import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  COMPUTER_RESTART_REFUSALS,
  COMPUTER_SIZE_REFUSALS,
  PutComputerSettings,
  RestartComputer,
} from '@magnet/api-contract';
import type {
  ComputerRestarted,
  ComputerSettings,
  ComputerSettingsSaved,
} from '@magnet/api-contract';
import { VmState } from '@magnet/guard-proto';
import type { Computer } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type { z } from 'zod';
import { hasFreshStepUp } from './channels.js';
import { answerOwnership, checkOwnership } from './computer.js';
import type { ComputerDeps } from './computer.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import type { Caller } from './route-auth.js';

const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };

export const COMPUTER_SETTINGS_PATH = /^\/v1\/agents\/([^/]+)\/computer\/settings$/;
export const COMPUTER_RESTART_PATH = /^\/v1\/agents\/([^/]+)\/computer\/restart$/;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 1024;
const MS_PER_SEC = 1000;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function isComputerSettingsRoute(method: string | undefined, path: string): boolean {
  if (method === 'POST') return COMPUTER_RESTART_PATH.test(path);
  return (method === 'GET' || method === 'PUT') && COMPUTER_SETTINGS_PATH.test(path);
}

type Ids = { userId: string; agentId: string };

type RuntimeSettings = Awaited<ReturnType<Client<typeof Computer>['getComputerSettings']>>;

function toSettings(s: RuntimeSettings): ComputerSettings {
  return {
    isolated: s.isolated,
    shared_enabled: s.sharedEnabled,
    root_enabled: s.rootEnabled,
    version: s.version,
    vcpus: s.vcpus ?? null,
    mem_mib: s.memMib ?? null,
    workspace_gib: s.workspaceGib ?? null,
    default_vcpus: s.defaultVcpus,
    default_mem_mib: s.defaultMemMib,
    default_workspace_gib: s.defaultWorkspaceGib,
    max_vcpus: s.maxVcpus,
    max_mem_mib: s.maxMemMib,
    max_workspace_gib: s.maxWorkspaceGib,
    booted_vcpus: s.bootedVcpus ?? null,
    booted_mem_mib: s.bootedMemMib ?? null,
    booted_workspace_gib: s.bootedWorkspaceGib ?? null,
    size_failure_reason: s.sizeFailureReason ?? null,
    programs_running: s.programsRunning,
    agents_on_vm: s.agentsOnVm,
  };
}

async function parsePut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutComputerSettings | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const parsed = PutComputerSettings.safeParse(raw);
  if (parsed.success) return parsed.data;
  const message = 'isolated, shared_enabled and expected_version required; root_enabled a boolean';
  sendError(res, HTTP_BAD_REQUEST, 'invalid_request', message);
  return undefined;
}

type Carried = Pick<ComputerSettings, 'vcpus' | 'mem_mib' | 'workspace_gib' | 'root_enabled'>;

async function carriedOf(
  computer: Client<typeof Computer>,
  ids: Ids,
  input: PutComputerSettings,
): Promise<Carried> {
  const { vcpus, mem_mib: memMib, workspace_gib: workspaceGib, root_enabled: rootEnabled } = input;
  if (
    vcpus !== undefined &&
    memMib !== undefined &&
    workspaceGib !== undefined &&
    rootEnabled !== undefined
  ) {
    return { vcpus, mem_mib: memMib, workspace_gib: workspaceGib, root_enabled: rootEnabled };
  }
  const stored = toSettings(await computer.getComputerSettings(ids, RPC));
  return {
    vcpus: vcpus === undefined ? stored.vcpus : vcpus,
    mem_mib: memMib === undefined ? stored.mem_mib : memMib,
    workspace_gib: workspaceGib === undefined ? stored.workspace_gib : workspaceGib,
    root_enabled: rootEnabled === undefined ? stored.root_enabled : rootEnabled,
  };
}

function refusalCode(err: ConnectError, known: readonly string[]): string | undefined {
  return known.includes(err.rawMessage) ? err.rawMessage : undefined;
}

async function refuseSave(
  computer: Client<typeof Computer>,
  ids: Ids,
  err: unknown,
  res: ServerResponse,
): Promise<void> {
  if (!(err instanceof ConnectError)) throw err;
  if (err.code === Code.InvalidArgument) {
    const code = refusalCode(err, COMPUTER_SIZE_REFUSALS) ?? 'invalid_request';
    return sendError(res, HTTP_BAD_REQUEST, code, code.replace(/_/g, ' '));
  }
  if (err.code !== Code.Aborted) throw err;
  const settings = toSettings(await computer.getComputerSettings(ids, RPC));
  const message = 'the settings changed; reload them';
  sendError(res, HTTP_CONFLICT, 'version_conflict', message, { settings });
}

function updateOf(ids: Ids, input: PutComputerSettings, size: Carried) {
  return {
    ...ids,
    isolated: input.isolated,
    sharedEnabled: input.shared_enabled,
    expectedVersion: input.expected_version,
    vcpus: size.vcpus ?? undefined,
    memMib: size.mem_mib ?? undefined,
    workspaceGib: size.workspace_gib ?? undefined,
    rootEnabled: size.root_enabled,
  };
}

async function mayRaiseRoot(
  computer: Client<typeof Computer>,
  ids: Ids,
  input: PutComputerSettings,
  res: ServerResponse,
): Promise<boolean> {
  if (input.root_enabled !== true) return true;
  const stored = toSettings(await computer.getComputerSettings(ids, RPC));
  if (!stored.root_enabled) {
    sendError(res, HTTP_FORBIDDEN, 'step_up_required', 'step-up required');
    return false;
  }
  if (stored.version === input.expected_version) return true;
  const message = 'the settings changed; reload them';
  sendError(res, HTTP_CONFLICT, 'version_conflict', message, { settings: stored });
  return false;
}

async function save(
  computer: Client<typeof Computer>,
  ids: Ids,
  input: PutComputerSettings,
  stepUp: boolean,
  res: ServerResponse,
): Promise<void> {
  if (!stepUp && !(await mayRaiseRoot(computer, ids, input, res))) return;
  const size = await carriedOf(computer, ids, input);
  try {
    const saved = await computer.updateComputerSettings(updateOf(ids, input, size), RPC);
    const body: ComputerSettingsSaved = { ...toSettings(saved), applies_on_next_wake: true };
    sendJson(res, HTTP_OK, body);
  } catch (err) {
    await refuseSave(computer, ids, err, res);
  }
}

async function put(
  computer: Client<typeof Computer>,
  ids: Ids,
  stepUp: boolean,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const input = await parsePut(req, res);
  if (input !== undefined) await save(computer, ids, input, stepUp, res);
}

async function readSettings(
  computer: Client<typeof Computer>,
  ids: { userId: string; agentId: string },
): Promise<ComputerSettings> {
  return toSettings(await computer.getComputerSettings(ids, RPC));
}

function failSettings(err: unknown, res: ServerResponse): void {
  const code = err instanceof ConnectError ? err.code : undefined;
  if (code === Code.PermissionDenied || code === Code.NotFound) {
    return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  }
  sendError(res, HTTP_BAD_GATEWAY, 'settings_unavailable', 'settings unavailable');
}

export function failRestart(err: unknown, res: ServerResponse): void {
  if (!(err instanceof ConnectError)) return failSettings(err, res);
  if (err.code === Code.Aborted) {
    return sendError(res, HTTP_CONFLICT, 'restart_conflict', 'the computer changed; try again');
  }
  const refused = refusalCode(err, COMPUTER_RESTART_REFUSALS);
  if (err.code === Code.FailedPrecondition && refused !== undefined) {
    return sendError(res, HTTP_CONFLICT, refused, refused.replace(/_/g, ' '));
  }
  if (err.code === Code.NotFound && err.rawMessage === 'vm_not_found') {
    return sendError(res, HTTP_NOT_FOUND, 'vm_not_found', 'the computer is not running');
  }
  failSettings(err, res);
}

export async function parseRestart<T>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const parsed = schema.safeParse({ confirm_stop_programs: false, ...(raw as object) });
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_request', 'confirm_stop_programs must be a boolean');
  return undefined;
}

export function sendRestarted(
  res: ServerResponse,
  done: { vmId: string; state: VmState; version: number },
): void {
  const body: ComputerRestarted = {
    vm_id: done.vmId,
    state: VmState[done.state] ?? 'UNSPECIFIED',
    version: done.version,
  };
  sendJson(res, HTTP_OK, body);
}

async function restart(
  computer: Client<typeof Computer>,
  ids: Ids,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const input = await parseRestart(req, res, RestartComputer);
  if (input === undefined) return;
  const fresh = input.reset_system_disk;
  try {
    const done = await computer.restartToApply(
      {
        ...ids,
        confirmStopPrograms: input.confirm_stop_programs,
        ...(fresh === undefined ? {} : { freshSystemDisk: fresh }),
      },
      RPC,
    );
    sendRestarted(res, done);
  } catch (err) {
    failRestart(err, res);
  }
}

async function route(
  computer: Client<typeof Computer>,
  ids: Ids,
  stepUp: boolean,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method === 'POST') return restart(computer, ids, req, res);
  if (req.method === 'PUT') return put(computer, ids, stepUp, req, res);
  sendJson(res, HTTP_OK, await readSettings(computer, ids));
}

function freshStepUp(deps: ComputerDeps, caller: Pick<Caller, 'acr' | 'authTime'>): boolean {
  return hasFreshStepUp(caller, Math.floor((deps.now ?? Date.now)() / MS_PER_SEC));
}

export async function handleComputerSettings(
  deps: ComputerDeps,
  { userId, ...claims }: Pick<Caller, 'userId' | 'acr' | 'authTime'>,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const agentId =
    (COMPUTER_SETTINGS_PATH.exec(path) ?? COMPUTER_RESTART_PATH.exec(path))?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const { computer } = deps;
  if (computer === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'settings_unavailable', 'settings not configured');
  }
  if (!answerOwnership(await checkOwnership(deps.agents, userId, agentId), res)) return;
  try {
    await route(computer, { userId, agentId }, freshStepUp(deps, claims), req, res);
  } catch (err) {
    failSettings(err, res);
  }
}

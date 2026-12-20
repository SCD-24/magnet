import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { RestartSharedComputer } from '@magnet/api-contract';
import type { SharedComputerAgent, SharedComputerStatus } from '@magnet/api-contract';
import { VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type { ComputerDeps } from './computer.js';
import {
  answerWith,
  decode,
  failPackages,
  forget,
  saveSettings,
  sendPackages,
} from './computer-packages.js';
import { failRestart, parseRestart, sendRestarted } from './computer-settings.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import { sendUpstreamError } from './upstream-errors.js';

export const SHARED_COMPUTER_PATH = '/v1/computer';
export const SHARED_RESTART_PATH = '/v1/computer/restart';
export const SHARED_PACKAGES_PATH = '/v1/computer/packages';
export const SHARED_PACKAGE_SETTINGS_PATH = '/v1/computer/package-settings';
export const SHARED_OFFER_PATH = /^\/v1\/computer\/packages\/offers\/([^/]+)$/;
export const SHARED_PACKAGE_PATH = /^\/v1\/computer\/packages\/([^/]+)$/;

const HTTP_OK = 200;
const HTTP_UNAVAILABLE = 503;
const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };

export type SharedComputerDeps = Pick<ComputerDeps, 'agents' | 'computer' | 'computerVmsAvailable'>;

type RuntimeShared = Awaited<ReturnType<Client<typeof Computer>['getSharedComputer']>>;

export function isSharedComputerRoute(method: string | undefined, path: string): boolean {
  if (path === SHARED_COMPUTER_PATH || path === SHARED_PACKAGES_PATH) return method === 'GET';
  if (path === SHARED_RESTART_PATH || SHARED_OFFER_PATH.test(path)) return method === 'POST';
  if (path === SHARED_PACKAGE_SETTINGS_PATH) return method === 'PUT';
  return SHARED_PACKAGE_PATH.test(path) && method === 'DELETE';
}

async function nameOf(
  agents: Client<typeof Agents>,
  userId: string,
  agentId: string,
): Promise<SharedComputerAgent | undefined> {
  try {
    const a = await agents.getAgent({ userId, agentId, includeArchived: true });
    return { id: agentId, handle: a.handle, name: a.name };
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return undefined;
    throw err;
  }
}

async function namesOf(
  agents: Client<typeof Agents>,
  userId: string,
  ids: string[],
): Promise<Map<string, SharedComputerAgent>> {
  const unique = [...new Set(ids)];
  const named = await Promise.all(unique.map((id) => nameOf(agents, userId, id)));
  return new Map(named.flatMap((a) => (a === undefined ? [] : [[a.id, a] as const])));
}

function toStatus(r: RuntimeShared, names: Map<string, SharedComputerAgent>): SharedComputerStatus {
  const pick = (ids: string[]) => ids.flatMap((id) => names.get(id) ?? []);
  return {
    exists: r.exists,
    vm_id: r.vmId,
    state: VmState[r.state] ?? 'UNSPECIFIED',
    version: r.version,
    agents: pick(r.agentIds),
    programs_running: r.programsRunning,
    root_agents: pick(r.rootAgentIds),
  };
}

async function status(
  agents: Client<typeof Agents>,
  computer: Client<typeof Computer>,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  let shared: RuntimeShared;
  try {
    shared = await computer.getSharedComputer({ userId }, RPC);
  } catch (err) {
    return sendUpstreamError(res, err, 'computer_unavailable');
  }
  try {
    const names = await namesOf(agents, userId, [...shared.agentIds, ...shared.rootAgentIds]);
    sendJson(res, HTTP_OK, toStatus(shared, names));
  } catch (err) {
    sendUpstreamError(res, err, 'registry_unavailable');
  }
}

async function restart(
  computer: Client<typeof Computer>,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const input = await parseRestart(req, res, RestartSharedComputer);
  if (input === undefined) return;
  const request = {
    userId,
    confirmStopPrograms: input.confirm_stop_programs ?? false,
    freshSystemDisk: input.reset_system_disk ?? false,
  };
  try {
    sendRestarted(res, await computer.restartSharedComputer(request, RPC));
  } catch (err) {
    failRestart(err, res);
  }
}

async function runPackages(
  computer: Client<typeof Computer>,
  userId: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const offer = SHARED_OFFER_PATH.exec(path);
  const pkg = SHARED_PACKAGE_PATH.exec(path);
  if (path === SHARED_PACKAGE_SETTINGS_PATH) return saveSettings(computer, userId, req, res);
  if (offer !== null) {
    const offerId = decode(offer[1] ?? '');
    return answerWith(req, res, (input) =>
      computer.answerSharedOffer({ userId, offerId, ...input }, RPC),
    );
  }
  if (pkg !== null) return forget(computer, userId, decode(pkg[1] ?? ''), res);
  sendPackages(res, await computer.listSharedPackages({ userId }, RPC));
}

export async function handleSharedComputer(
  deps: SharedComputerDeps,
  userId: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { computer } = deps;
  if (deps.computerVmsAvailable === false || computer === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'no computer available');
  }
  if (path === SHARED_COMPUTER_PATH) return status(deps.agents, computer, userId, res);
  if (path === SHARED_RESTART_PATH) return restart(computer, userId, req, res);
  try {
    await runPackages(computer, userId, path, req, res);
  } catch (err) {
    failPackages(err, res);
  }
}

export function dispatchSharedComputer(
  deps: SharedComputerDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSharedComputerRoute(req.method, path)) return null;
  return handleSharedComputer(deps, userId, path, req, res);
}

import {
  AnswerPackageOfferResult,
  COMPUTER_STREAM_BEARER_PROTOCOL,
  ComputerControlResponse,
  ComputerPackages,
  ComputerRestarted,
  ComputerSettings,
  ComputerSettingsSaved,
  ComputerStatus,
  ComputerViewTicket,
  PackageSettings,
  SharedComputerStatus,
  type AnswerPackageOffer,
  type ComputerControlRequest,
  type PutComputerSettings,
  type RestartComputer,
  type RestartSharedComputer,
} from '@magnet/api-contract';
import { z } from 'zod';
import { ApiError, send, withQuery, type ApiConfig } from './api';
import type { RenewResult } from './auth';

/** Subprotocol noVNC offers; the gateway selects it over the bearer one. */
const BINARY_PROTOCOL = 'binary';
const HTTP_NOT_FOUND = 404;

/** A wake an agent registered with the computer tool's wake_when, still pending. */
export const PendingWake = z.object({
  id: z.string(),
  agent_id: z.string(),
  /** `timer`, or `program` (it waits for `program_name` to exit). */
  kind: z.string(),
  program_name: z.string(),
  /** The agent's note: untrusted plain text. */
  note: z.string(),
  /** When it fires at the latest, epoch seconds. */
  deadline_at: z.number(),
  created_at: z.number(),
  /**
   * Set only for a wake that is past its deadline and that the runtime holds back because a task
   * of its agent is queued or running. Absent or null: not due, nothing holds it, or unknown.
   */
  hold: z
    .object({
      task_id: z.string(),
      /** `queued` or `running`. */
      task_status: z.string(),
      /** When that task was created, epoch seconds; 0 when unknown. */
      task_since: z.number(),
      /** Seconds since the wake was due. */
      held_secs: z.number(),
      /** Held for the runtime's maximum hold age (six hours): flagged only, still pending. */
      stale: z.boolean().default(false),
    })
    .nullish(),
});
export type PendingWake = z.infer<typeof PendingWake>;
const PendingWakes = z.object({ wakes: z.array(PendingWake) });

/** Calls of the computer API (`/v1/agents/{id}/computer`). Failures reject with an ApiError. */
export interface ComputerApi {
  /** What the viewer sees of the agent's computer. Never wakes it. */
  getComputerStatus(agentId: string): Promise<ComputerStatus>;
  /** Wakes the computer if needed and issues a single-use, 60 s stream ticket. */
  createViewTicket(agentId: string): Promise<ComputerViewTicket>;
  /**
   * Takes the input lock from the agent or hands it back, guarded by the `lock_version` the caller
   * saw. A stale version rejects with a 409 ApiError whose `body.current` holds the lock now.
   */
  setControl(agentId: string, request: ComputerControlRequest): Promise<ComputerControlResponse>;
  /** Where the agent's computer runs: the shared VM or one of its own, and the /shared mount. */
  getComputerSettings(agentId: string): Promise<ComputerSettings>;
  /**
   * Saves the placement, guarded by the `version` the caller saw. A stale version rejects with a
   * 409 ApiError whose `body.settings` holds the settings now stored.
   */
  putComputerSettings(
    agentId: string,
    request: PutComputerSettings,
  ): Promise<ComputerSettingsSaved>;
  /**
   * Restarts the computer so a stored size applies. Rejects with a 409 ApiError whose `reason` is
   * `restart_input_held`, `restart_tasks_unfinished`, `restart_programs_running`,
   * `restart_in_progress` or `restart_conflict`, and with a 404 (`vm_not_found`) when the computer is not running.
   * `reset_system_disk: true` boots onto a fresh system disk instead (the workspace is kept).
   */
  restartComputer(agentId: string, request: RestartComputer): Promise<ComputerRestarted>;
  /**
   * Deletes the agent's own computer once its settings no longer use it. Resolves also when there
   * was none; rejects with a 409 ApiError while the agent uses it again and a 503 while busy.
   */
  deleteOwnComputer(agentId: string): Promise<void>;
  /** The approved packages, the open reinstall offer (if any) and whether the VM is shared. */
  listPackages(agentId: string): Promise<ComputerPackages>;
  /**
   * Answers a reinstall offer. Rejects with a 404 ApiError when the offer is gone and a 409 when it
   * is no longer pending; either way the caller reads the packages again.
   */
  answerOffer(
    agentId: string,
    offerId: string,
    answer: AnswerPackageOffer,
  ): Promise<AnswerPackageOfferResult>;
  /**
   * Drops a package from the approved list (future offers only; nothing is uninstalled). Resolves
   * also when it was already gone (404).
   */
  forgetPackage(agentId: string, name: string): Promise<void>;
  /**
   * Turns the per-user automatic reinstall of approved packages after a reset on or off. Resolves
   * with the stored value.
   */
  setPackageSettings(agentId: string, autoReinstall: boolean): Promise<PackageSettings>;
  /** The agent's pending wakes (`GET /v1/computer/wakes`), soonest deadline first. */
  listWakes(agentId: string): Promise<PendingWake[]>;
  /** Cancels one of the caller's pending wakes; rejects with a 404 ApiError when it is gone. */
  cancelWake(wakeId: string): Promise<void>;
}

/**
 * Calls of the user-level computer API (`/v1/computer`): the one computer shared by all the user's
 * agents. No call takes an agent id. Failures reject with an ApiError.
 */
export interface SharedComputerApi {
  /** The shared computer's state, its agents and the agents with root. Never wakes it. */
  getSharedComputer(): Promise<SharedComputerStatus>;
  /**
   * Restarts the shared computer, or with `reset_system_disk: true` boots it onto a fresh system
   * disk. Rejects like {@link ComputerApi.restartComputer}.
   */
  restartComputer(request: RestartSharedComputer): Promise<ComputerRestarted>;
  /** The approved packages, the open reinstall offer (if any) and the automatic-reinstall switch. */
  listPackages(): Promise<ComputerPackages>;
  /** Answers a reinstall offer; rejects like {@link ComputerApi.answerOffer}. */
  answerOffer(offerId: string, answer: AnswerPackageOffer): Promise<AnswerPackageOfferResult>;
  /** Drops a package from the approved list. Resolves also when it was already gone (404). */
  forgetPackage(name: string): Promise<void>;
  /** Turns the automatic reinstall of approved packages on or off; resolves with the stored value. */
  setPackageSettings(autoReinstall: boolean): Promise<PackageSettings>;
}

/** Everything the Computer tab needs to read the status and open the live view. */
export interface ComputerAccess {
  api: ComputerApi;
  /** WebSocket URL of the desktop stream, without a query (`ws://host/v1/computer/stream`). */
  streamUrl: string;
  /** Current bearer token, or null once signed out. */
  getToken: () => string | null;
  /**
   * Renews the credentials (shared, deduplicated) after the stream closes with 4401. Without it
   * a 4401 ends the live view as signed out.
   */
  renew?: () => Promise<RenewResult>;
  /** The user-level (shared computer) client; absent where only the agent tab is wired. */
  shared?: SharedComputerApi;
}

function computerUrl(base: string, agentId: string, suffix = ''): string {
  return `${base}/v1/agents/${encodeURIComponent(agentId)}/computer${suffix}`;
}

/** One request to a path under the agent's computer. */
type Call = (
  agentId: string,
  suffix: string,
  body?: unknown,
  method?: 'POST' | 'PUT' | 'DELETE',
) => Promise<unknown>;

/** One request to a path under one computer (the agent's, or the shared one). */
type ScopedCall = (
  suffix: string,
  body?: unknown,
  method?: 'POST' | 'PUT' | 'DELETE',
) => Promise<unknown>;

/** The approved-package calls against one computer; both clients build theirs from these. */
function packageCalls(
  call: ScopedCall,
): Omit<SharedComputerApi, 'getSharedComputer' | 'restartComputer'> {
  return {
    listPackages: async () => ComputerPackages.parse(await call('/packages')),
    answerOffer: async (offerId, answer) =>
      AnswerPackageOfferResult.parse(
        await call(`/packages/offers/${encodeURIComponent(offerId)}`, answer, 'POST'),
      ),
    forgetPackage: async (name) => {
      await call(`/packages/${encodeURIComponent(name)}`, undefined, 'DELETE').catch(
        ignoreNotFound,
      );
    },
    setPackageSettings: async (autoReinstall) =>
      PackageSettings.parse(await call('/package-settings', { autoReinstall }, 'PUT')),
  };
}

/** The package calls of the agent client: the agent id selects the computer. */
function agentPackageCalls(
  call: Call,
): Pick<ComputerApi, 'listPackages' | 'answerOffer' | 'forgetPackage' | 'setPackageSettings'> {
  const scoped = (agentId: string) => packageCalls((...args) => call(agentId, ...args));
  return {
    listPackages: (agentId) => scoped(agentId).listPackages(),
    answerOffer: (agentId, offerId, answer) => scoped(agentId).answerOffer(offerId, answer),
    forgetPackage: (agentId, name) => scoped(agentId).forgetPackage(name),
    setPackageSettings: (agentId, autoReinstall) =>
      scoped(agentId).setPackageSettings(autoReinstall),
  };
}

/**
 * Creates the computer client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the computer client.
 */
export function computerApi(config: ApiConfig): ComputerApi {
  const call: Call = (agentId, suffix, body, method) =>
    send<unknown>(config, computerUrl(config.apiUrl, agentId, suffix), body, method);
  return {
    getComputerStatus: async (agentId) => ComputerStatus.parse(await call(agentId, '')),
    getComputerSettings: async (agentId) =>
      ComputerSettings.parse(await call(agentId, '/settings')),
    putComputerSettings: async (agentId, request) =>
      ComputerSettingsSaved.parse(await call(agentId, '/settings', request, 'PUT')),
    restartComputer: async (agentId, request) =>
      ComputerRestarted.parse(await call(agentId, '/restart', request, 'POST')),
    deleteOwnComputer: async (agentId) => {
      await call(agentId, '/own', undefined, 'DELETE');
    },
    setControl: async (agentId, request) =>
      ComputerControlResponse.parse(await call(agentId, '/control', request, 'POST')),
    createViewTicket: async (agentId) =>
      ComputerViewTicket.parse(await call(agentId, '/view-ticket', {}, 'POST')),
    ...agentPackageCalls(call),
    ...wakeCalls(config),
  };
}

/** The wake calls (`/v1/computer/wakes`): user-scoped, filtered to one agent when listing. */
function wakeCalls(config: ApiConfig): Pick<ComputerApi, 'listWakes' | 'cancelWake'> {
  const base = `${config.apiUrl}/v1/computer/wakes`;
  return {
    listWakes: async (agentId) =>
      PendingWakes.parse(await send<unknown>(config, withQuery(base, { agent_id: agentId }))).wakes,
    cancelWake: async (wakeId) => {
      await send<unknown>(config, `${base}/${encodeURIComponent(wakeId)}/cancel`, {}, 'POST');
    },
  };
}

/**
 * Creates the user-level client of the shared computer. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the shared computer client.
 */
export function sharedComputerApi(config: ApiConfig): SharedComputerApi {
  const call: ScopedCall = (suffix, body, method) =>
    send<unknown>(config, `${config.apiUrl}/v1/computer${suffix}`, body, method);
  return {
    getSharedComputer: async () => SharedComputerStatus.parse(await call('')),
    restartComputer: async (request) =>
      ComputerRestarted.parse(await call('/restart', request, 'POST')),
    ...packageCalls(call),
  };
}

/** Swallows a 404 (already gone); rethrows anything else. */
function ignoreNotFound(error: unknown): void {
  if (error instanceof ApiError && error.status === HTTP_NOT_FOUND) return;
  throw error;
}

/**
 * URL and subprotocols of one stream connection. The bearer rides in a subprotocol because
 * browsers cannot set headers on a WebSocket.
 * @param streamUrl - stream endpoint without a query.
 * @param agentId - agent whose desktop to watch.
 * @param ticket - fresh single-use ticket.
 * @param token - bearer token.
 * @returns what to pass to `new WebSocket`.
 */
export function computerStreamTarget(
  streamUrl: string,
  agentId: string,
  ticket: string,
  token: string,
): { url: string; protocols: string[] } {
  const query = new URLSearchParams({ ticket, agent: agentId });
  return {
    url: `${streamUrl}?${query.toString()}`,
    protocols: [BINARY_PROTOCOL, `${COMPUTER_STREAM_BEARER_PROTOCOL}${token}`],
  };
}

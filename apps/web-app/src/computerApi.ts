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

const BINARY_PROTOCOL = 'binary';
const HTTP_NOT_FOUND = 404;

export const PendingWake = z.object({
  id: z.string(),
  agent_id: z.string(),
  kind: z.string(),
  program_name: z.string(),
  note: z.string(),
  deadline_at: z.number(),
  created_at: z.number(),
  hold: z
    .object({
      task_id: z.string(),
      task_status: z.string(),
      task_since: z.number(),
      held_secs: z.number(),
      stale: z.boolean().default(false),
    })
    .nullish(),
});
export type PendingWake = z.infer<typeof PendingWake>;
const PendingWakes = z.object({ wakes: z.array(PendingWake) });

export interface ComputerApi {
  getComputerStatus(agentId: string): Promise<ComputerStatus>;
  createViewTicket(agentId: string): Promise<ComputerViewTicket>;
  setControl(agentId: string, request: ComputerControlRequest): Promise<ComputerControlResponse>;
  getComputerSettings(agentId: string): Promise<ComputerSettings>;
  putComputerSettings(
    agentId: string,
    request: PutComputerSettings,
  ): Promise<ComputerSettingsSaved>;
  restartComputer(agentId: string, request: RestartComputer): Promise<ComputerRestarted>;
  deleteOwnComputer(agentId: string): Promise<void>;
  listPackages(agentId: string): Promise<ComputerPackages>;
  answerOffer(
    agentId: string,
    offerId: string,
    answer: AnswerPackageOffer,
  ): Promise<AnswerPackageOfferResult>;
  forgetPackage(agentId: string, name: string): Promise<void>;
  setPackageSettings(agentId: string, autoReinstall: boolean): Promise<PackageSettings>;
  listWakes(agentId: string): Promise<PendingWake[]>;
  cancelWake(wakeId: string): Promise<void>;
}

export interface SharedComputerApi {
  getSharedComputer(): Promise<SharedComputerStatus>;
  restartComputer(request: RestartSharedComputer): Promise<ComputerRestarted>;
  listPackages(): Promise<ComputerPackages>;
  answerOffer(offerId: string, answer: AnswerPackageOffer): Promise<AnswerPackageOfferResult>;
  forgetPackage(name: string): Promise<void>;
  setPackageSettings(autoReinstall: boolean): Promise<PackageSettings>;
}

export interface ComputerAccess {
  api: ComputerApi;
  streamUrl: string;
  getToken: () => string | null;
  renew?: () => Promise<RenewResult>;
  shared?: SharedComputerApi;
}

function computerUrl(base: string, agentId: string, suffix = ''): string {
  return `${base}/v1/agents/${encodeURIComponent(agentId)}/computer${suffix}`;
}

type Call = (
  agentId: string,
  suffix: string,
  body?: unknown,
  method?: 'POST' | 'PUT' | 'DELETE',
) => Promise<unknown>;

type ScopedCall = (
  suffix: string,
  body?: unknown,
  method?: 'POST' | 'PUT' | 'DELETE',
) => Promise<unknown>;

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

function ignoreNotFound(error: unknown): void {
  if (error instanceof ApiError && error.status === HTTP_NOT_FOUND) return;
  throw error;
}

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

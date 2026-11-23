import {
  DevUserSettings,
  PrApprovalSettings,
  type PutDevUserSettingsBody,
  type PutPrApprovalBody,
} from '@magnet/api-contract/plan-view';
import { send, type ApiConfig } from './api';

/** The Guard's destination gate mode. Unknown or unreadable counts as off. */
export type GateMode = 'off' | 'shadow' | 'enforce';

/** GET /v1/gate/status. */
export interface GateStatus {
  mode: GateMode;
  skipAll: boolean;
  overrideAgentIds: string[];
  /** The agents whose skip-all is on. */
  skipAllAgentIds: string[];
}

/** One tool of an agent that can reach outside Magnet. */
export interface OutboundTool {
  toolId: string;
  name: string;
  /** True for anything but a built-in tool. */
  connector: boolean;
  /** The exact hosts the catalogue names; a run grant can cover these. */
  hosts: string[];
  /** True when the catalogue names no fixed list of sites, so each new one asks. */
  anySite: boolean;
}

/** One agent with its outbound tools. */
export interface OutboundAgent {
  agentId: string;
  handle: string;
  tools: OutboundTool[];
}

/** One allowlist entry. */
export interface AllowEntry {
  id: string;
  /** Null for all of the user's agents. */
  agentId: string | null;
  host: string;
  source: string;
}

/** A user's named list of exact hosts. */
export interface Bundle {
  id: string;
  name: string;
  hosts: string[];
  /** True while allowlist rows written for this bundle exist. */
  allowed: boolean;
}

/** GET /v1/gate/tasks/:id/run. */
export interface TaskRun {
  runId: string | null;
  agentId: string;
  open: boolean;
}

/** Calls of the gate settings API (`/v1/gate`). */
export interface GateApi {
  status(): Promise<GateStatus>;
  outbound(): Promise<{ agents: OutboundAgent[] }>;
  setSkipAll(enabled: boolean): Promise<{ enabled: boolean }>;
  setAgentSkipAll(agentId: string, enabled: boolean): Promise<{ enabled: boolean }>;
  setOverride(agentId: string, enabled: boolean): Promise<{ enabled: boolean }>;
  listAllow(): Promise<{ entries: AllowEntry[] }>;
  addAllow(host: string, agentId?: string): Promise<unknown>;
  removeAllow(id: string): Promise<void>;
  listBundles(): Promise<{ bundles: Bundle[] }>;
  addBundle(name: string, hosts: string[]): Promise<Bundle>;
  /** Idempotent: a bundle of that template's name already there is returned. */
  addBundleFromTemplate(template: string): Promise<Bundle>;
  editBundle(id: string, name: string, hosts: string[]): Promise<Bundle>;
  removeBundle(id: string): Promise<void>;
  setBundleAllowed(id: string, allowed: boolean): Promise<Bundle>;
  taskRun(taskId: string): Promise<TaskRun>;
  grantRun(taskId: string, hosts: string[]): Promise<unknown>;
  /** Rejects with a 404 ApiError while the deployment has not switched native development on. */
  getPrApproval(): Promise<PrApprovalSettings>;
  /** A 403 `step_up_required` ApiError answers setting `auto` without a fresh step-up. */
  putPrApproval(body: PutPrApprovalBody): Promise<PrApprovalSettings>;
  /** Rejects with a 404 ApiError while the deployment has not switched native development on. */
  getDevSettings(): Promise<DevUserSettings>;
  /** A 422 ApiError answers days outside 1 to 30. */
  putDevSettings(body: PutDevUserSettingsBody): Promise<DevUserSettings>;
}

const id = (value: string): string => encodeURIComponent(value);

type BundleCalls = Pick<
  GateApi,
  | 'listBundles'
  | 'addBundle'
  | 'addBundleFromTemplate'
  | 'editBundle'
  | 'removeBundle'
  | 'setBundleAllowed'
>;

function bundleCalls(config: ApiConfig, url: string): BundleCalls {
  return {
    listBundles: () => send(config, url),
    addBundle: (name, hosts) => send(config, url, { name, hosts }),
    addBundleFromTemplate: (template) => send(config, `${url}/from-template`, { template }),
    editBundle: (bundle, name, hosts) =>
      send(config, `${url}/${id(bundle)}`, { name, hosts }, 'PUT'),
    removeBundle: (bundle) => send(config, `${url}/${id(bundle)}`, undefined, 'DELETE'),
    setBundleAllowed: (bundle, allowed) =>
      send(config, `${url}/${id(bundle)}/allowed`, { allowed }, 'PUT'),
  };
}

function prApprovalCalls(
  config: ApiConfig,
  url: string,
): Pick<GateApi, 'getPrApproval' | 'putPrApproval'> {
  return {
    getPrApproval: async () => PrApprovalSettings.parse(await send(config, url)),
    putPrApproval: async (body) => PrApprovalSettings.parse(await send(config, url, body, 'PUT')),
  };
}

function devSettingsCalls(
  config: ApiConfig,
  url: string,
): Pick<GateApi, 'getDevSettings' | 'putDevSettings'> {
  return {
    getDevSettings: async () => DevUserSettings.parse(await send(config, url)),
    putDevSettings: async (body) => DevUserSettings.parse(await send(config, url, body, 'PUT')),
  };
}

/**
 * The calls of `/v1/gate`.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function gateApi(config: ApiConfig): GateApi {
  const base = `${config.apiUrl}/v1/gate`;
  return {
    status: () => send(config, `${base}/status`),
    outbound: () => send(config, `${base}/outbound`),
    setSkipAll: (enabled) => send(config, `${base}/skip-all`, { enabled }, 'PUT'),
    setAgentSkipAll: (agentId, enabled) =>
      send(config, `${base}/agents/${id(agentId)}/skip-all`, { enabled }, 'PUT'),
    setOverride: (agentId, enabled) =>
      send(config, `${base}/agents/${id(agentId)}/override`, { enabled }, 'PUT'),
    listAllow: () => send(config, `${base}/allowlist`),
    addAllow: (host, agentId) => send(config, `${base}/allowlist`, { host, agentId }),
    removeAllow: (entry) => send(config, `${base}/allowlist/${id(entry)}`, undefined, 'DELETE'),
    ...bundleCalls(config, `${base}/bundles`),
    taskRun: (taskId) => send(config, `${base}/tasks/${id(taskId)}/run`),
    grantRun: (taskId, hosts) => send(config, `${base}/run-grants`, { taskId, hosts }),
    ...prApprovalCalls(config, `${base}/pr-approval`),
    ...devSettingsCalls(config, `${config.apiUrl}/v1/me/dev-settings`),
  };
}

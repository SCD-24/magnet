import {
  DevUserSettings,
  PrApprovalSettings,
  type PutDevUserSettingsBody,
  type PutPrApprovalBody,
} from '@magnet/api-contract/plan-view';
import { send, type ApiConfig } from './api';

export type GateMode = 'off' | 'shadow' | 'enforce';

export interface GateStatus {
  mode: GateMode;
  skipAll: boolean;
  overrideAgentIds: string[];
  skipAllAgentIds: string[];
}

export interface OutboundTool {
  toolId: string;
  name: string;
  connector: boolean;
  hosts: string[];
  anySite: boolean;
}

export interface OutboundAgent {
  agentId: string;
  handle: string;
  tools: OutboundTool[];
}

export interface AllowEntry {
  id: string;
  agentId: string | null;
  host: string;
  source: string;
}

export interface Bundle {
  id: string;
  name: string;
  hosts: string[];
  allowed: boolean;
}

export interface TaskRun {
  runId: string | null;
  agentId: string;
  open: boolean;
}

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
  addBundleFromTemplate(template: string): Promise<Bundle>;
  editBundle(id: string, name: string, hosts: string[]): Promise<Bundle>;
  removeBundle(id: string): Promise<void>;
  setBundleAllowed(id: string, allowed: boolean): Promise<Bundle>;
  taskRun(taskId: string): Promise<TaskRun>;
  grantRun(taskId: string, hosts: string[]): Promise<unknown>;
  getPrApproval(): Promise<PrApprovalSettings>;
  putPrApproval(body: PutPrApprovalBody): Promise<PrApprovalSettings>;
  getDevSettings(): Promise<DevUserSettings>;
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

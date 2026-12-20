import type { Client } from '@connectrpc/connect';
import { sendJson } from '@magnet/service-kit';
import type { ProviderConnections } from '@magnet/guard-proto';
import type { ServerResponse } from 'node:http';
import { ensureFirstAgent } from './agent-bootstrap.js';
import type { BootstrapDeps } from './agent-bootstrap.js';
import type { ServerBuild } from './config.js';
import { readLicense } from './license-status.js';
import type { LicenseDeps } from './license-status.js';
import { MODEL_PROVIDER_NAMES } from './model-providers.js';

export interface MeDeps extends BootstrapDeps {
  providerConnections?: Client<typeof ProviderConnections> | undefined;
  providersTimeoutMs?: number | undefined;
  server?: ServerBuild | undefined;
  licenseKey?: string | undefined;
  licenseServerUrl?: string | undefined;
  now?: (() => number) | undefined;
  licensePublicKeys?: LicenseDeps['licensePublicKeys'];
}

export const ME_PROVIDERS_TIMEOUT_MS = 1500;
const HTTP_OK = 200;

async function providersReady(deps: MeDeps, userId: string): Promise<boolean | null> {
  if (deps.providerConnections === undefined) return null;
  const timeoutMs = deps.providersTimeoutMs ?? ME_PROVIDERS_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const call = deps.providerConnections.listConnections({ userId }, { timeoutMs });
    const r = await Promise.race([call, deadline]);
    return r === null
      ? null
      : r.connections.some(
          (x) =>
            (x.status === 'active' || x.hasApiKey) &&
            (MODEL_PROVIDER_NAMES as readonly string[]).includes(x.provider),
        );
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function sendMe(
  deps: MeDeps,
  c: { userId: string; username: string; defaultAgentId: string; isAdmin?: boolean },
  res: ServerResponse,
): Promise<void> {
  const { userId, username, defaultAgentId } = c;
  const [modelProvidersReady, boot, license] = await Promise.all([
    providersReady(deps, userId),
    ensureFirstAgent(deps, c),
    readLicense(deps, c.isAdmin === true),
  ]);
  const dflt = boot.agentId ?? (defaultAgentId || null);
  sendJson(res, HTTP_OK, {
    ...{ userId, username, defaultAgentId: dflt, modelProvidersReady },
    agentBootstrap: boot.status,
    isAdmin: c.isAdmin === true,
    ...(deps.server ? { server: deps.server } : {}),
    ...(license ? { license } : {}),
  });
}

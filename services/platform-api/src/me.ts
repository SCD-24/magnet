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

/** Dependencies of GET /v1/me. */
export interface MeDeps extends BootstrapDeps {
  /** ProviderConnections client; absent when MODEL_GATEWAY_URL is unset. */
  providerConnections?: Client<typeof ProviderConnections> | undefined;
  /** Deadline for the ListConnections call; defaults to {@link ME_PROVIDERS_TIMEOUT_MS}. */
  providersTimeoutMs?: number | undefined;
  /** Server build; absent when MAGNET_VERSION has no value, the body then has no `server`. */
  server?: ServerBuild | undefined;
  /** MAGNET_LICENSE_KEY; unset means no key (the state is then `unregistered`). */
  licenseKey?: string | undefined;
  /** MAGNET_LICENSE_SERVER_URL; unset means no license server (state `unregistered`). */
  licenseServerUrl?: string | undefined;
  /** Clock in epoch milliseconds (tests); defaults to `Date.now`. */
  now?: (() => number) | undefined;
  /** Test-only lease public keys; see {@link LicenseDeps}. Never set in production. */
  licensePublicKeys?: LicenseDeps['licensePublicKeys'];
}

/** Deadline for the ListConnections call behind GET /v1/me, in milliseconds. */
export const ME_PROVIDERS_TIMEOUT_MS = 1500;
const HTTP_OK = 200;

/**
 * Whether any provider has a usable credential (active, or a stored key the gateway falls back to); null when unknown (never throws).
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 */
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

/**
 * Answer GET /v1/me.
 * @param deps - route dependencies.
 * @param c - authenticated caller.
 * @param res - response.
 */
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

/**
 * The Vault KV v2 endpoint of the MCP end-to-end harness: the user's one credential and the host
 * index that routes it. The proxy checks that the token's agent is on the route of the handle for
 * the destination host before it reads the credential (`credential_not_owned` /
 * `secret_not_attached_to_you` otherwise), so the route lists the seeded agent. Anything else is a 404.
 */
import { createServer } from 'node:http';
import { listenEphemeral } from '@magnet/service-kit/testing';
import type { EphemeralServer } from '@magnet/service-kit/testing';

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

/** What the fake Vault serves and to whom. */
export interface VaultSeed {
  /** Vault token the proxy presents. */
  token: string;
  userId: string;
  /** The one agent the route lists. */
  agentId: string;
  handle: string;
  /** Destination host the route is indexed under. */
  host: string;
  secret: string;
}

/** Starts the fake Vault on an ephemeral loopback port. */
export function startVault(seed: VaultSeed): Promise<EphemeralServer> {
  const base = `/v1/secret/data/users/${seed.userId}`;
  const route = {
    handle: seed.handle,
    prefixes: [],
    agents: [seed.agentId],
    unscoped_default: false,
    respect_existing_auth: false,
    ask_each_time: false,
    allow_unattended: false,
  };
  const docs = new Map<string, unknown>([
    [`${base}/creds/${seed.handle}`, { header: 'Authorization', value: seed.secret }],
    [`${base}/hosts/${seed.host}`, { routes: [route] }],
  ]);
  const http = createServer((req, res) => {
    const doc = req.headers['x-vault-token'] === seed.token ? docs.get(req.url ?? '') : undefined;
    res.statusCode = doc === undefined ? HTTP_NOT_FOUND : HTTP_OK;
    res.setHeader('content-type', 'application/json');
    res.end(doc === undefined ? '{}' : JSON.stringify({ data: { data: doc } }));
  });
  return listenEphemeral(http);
}

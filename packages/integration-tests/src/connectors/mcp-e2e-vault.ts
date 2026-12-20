import { createServer } from 'node:http';
import { listenEphemeral } from '@magnet/service-kit/testing';
import type { EphemeralServer } from '@magnet/service-kit/testing';

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

export interface VaultSeed {
  token: string;
  userId: string;
  agentId: string;
  handle: string;
  host: string;
  secret: string;
}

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

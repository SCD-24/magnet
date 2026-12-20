import { connect } from 'node:net';
import { createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { EntryService } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';

const TRUST_DOMAIN = 'magnet.local';
const AGENT_PATH_PREFIX = '/agent/';
const PARENT_PATH = '/spire/agent/x509pop/spire-agent';
const SELECTOR_TYPE = 'magnet';
const SELECTOR_VALUE_PREFIX = 'agent:';
const UNIX_PREFIX = 'unix://';
const CODE_OK = 0;
const CODE_NOT_FOUND = 5;
const CODE_ALREADY_EXISTS = 6;
export const SPIRE_CALL_TIMEOUT_MS = 5000;

interface ResultStatus {
  id?: string;
  status?: { code: number; message: string } | undefined;
}

interface SpiffeId {
  trustDomain: string;
  path: string;
}

export interface SpireEntryClient {
  batchCreateEntry(req: {
    entries: {
      spiffeId: SpiffeId;
      parentId: SpiffeId;
      selectors: { type: string; value: string }[];
    }[];
  }): Promise<{ results: ResultStatus[] }>;
  listEntries(req: { filter: { bySpiffeId: SpiffeId } }): Promise<{ entries: { id: string }[] }>;
  batchDeleteEntry(req: { ids: string[] }): Promise<{ results: ResultStatus[] }>;
}

export interface SpireEntries {
  ensureAgentEntry(agentId: string): Promise<void>;
  removeAgentEntry(agentId: string): Promise<void>;
}

const agentSpiffeId = (agentId: string): SpiffeId => ({
  trustDomain: TRUST_DOMAIN,
  path: `${AGENT_PATH_PREFIX}${agentId}`,
});

function assertResults(op: string, results: ResultStatus[], tolerated: readonly number[]): void {
  for (const { status } of results) {
    const code = status?.code ?? CODE_OK;
    if (code !== CODE_OK && !tolerated.includes(code)) {
      throw new Error(`spire ${op} failed (code ${String(code)}): ${status?.message ?? ''}`);
    }
  }
}

async function withTimeout<T>(what: string, op: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`spire ${what} timed out after ${String(SPIRE_CALL_TIMEOUT_MS)}ms`)),
      SPIRE_CALL_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([op(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function createEntry(client: SpireEntryClient, agentId: string): Promise<void> {
  const { results } = await client.batchCreateEntry({
    entries: [
      {
        spiffeId: agentSpiffeId(agentId),
        parentId: { trustDomain: TRUST_DOMAIN, path: PARENT_PATH },
        selectors: [{ type: SELECTOR_TYPE, value: `${SELECTOR_VALUE_PREFIX}${agentId}` }],
      },
    ],
  });
  assertResults('create entry', results, [CODE_ALREADY_EXISTS]);
}

async function deleteEntries(client: SpireEntryClient, agentId: string): Promise<boolean> {
  const { entries } = await client.listEntries({ filter: { bySpiffeId: agentSpiffeId(agentId) } });
  if (entries.length === 0) return false;
  const { results } = await client.batchDeleteEntry({ ids: entries.map((e) => e.id) });
  assertResults('delete entry', results, [CODE_NOT_FOUND]);
  return true;
}

function singleFlight(op: (agentId: string) => Promise<void>): (agentId: string) => Promise<void> {
  const inFlight = new Map<string, Promise<void>>();
  return (agentId) => {
    const running = inFlight.get(agentId);
    if (running !== undefined) return running;
    const call = op(agentId).finally(() => inFlight.delete(agentId));
    inFlight.set(agentId, call);
    return call;
  };
}

export function createSpireEntries(deps: {
  client: SpireEntryClient;
  logger: Logger;
}): SpireEntries {
  const { client, logger } = deps;
  return {
    ensureAgentEntry: singleFlight(async (agentId) => {
      await withTimeout('ensure entry', () => createEntry(client, agentId));
      logger.info({ event: 'spire.entry_ensured', agentId }, 'agent SPIRE entry registered');
    }),
    async removeAgentEntry(agentId) {
      if (!(await withTimeout('remove entry', () => deleteEntries(client, agentId)))) return;
      logger.info({ event: 'spire.entry_removed', agentId }, 'agent SPIRE entry removed');
    },
  };
}

function entryClient(address: string): SpireEntryClient {
  const socket = address.startsWith(UNIX_PREFIX) ? address.slice(UNIX_PREFIX.length) : undefined;
  const transport =
    socket === undefined
      ? createGrpcTransport({ baseUrl: address, defaultTimeoutMs: SPIRE_CALL_TIMEOUT_MS })
      : createGrpcTransport({
          baseUrl: 'http://localhost',
          defaultTimeoutMs: SPIRE_CALL_TIMEOUT_MS,
          nodeOptions: { createConnection: () => connect(socket) },
        });
  return createClient(EntryService, transport);
}

const DISABLED: SpireEntries = {
  ensureAgentEntry: () => Promise.resolve(),
  removeAgentEntry: () => Promise.resolve(),
};

export function spireEntriesFromConfig(
  config: { SPIRE_SERVER_ADDRESS?: string | undefined },
  logger: Logger,
): SpireEntries {
  if (config.SPIRE_SERVER_ADDRESS === undefined) {
    logger.warn(
      { event: 'spire.disabled', reason: 'spire_server_address_unset' },
      'agent SPIRE entries disabled: SPIRE_SERVER_ADDRESS unset; agents get no SVID',
    );
    return DISABLED;
  }
  return createSpireEntries({ client: entryClient(config.SPIRE_SERVER_ADDRESS), logger });
}

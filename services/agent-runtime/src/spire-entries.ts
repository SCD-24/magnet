import { connect } from 'node:net';
import { createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { EntryService } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';

/** SPIRE trust domain of the dev stack (infra/spire/server.conf). */
const TRUST_DOMAIN = 'magnet.local';
/** SPIFFE path prefix of an agent identity: spiffe://magnet.local/agent/<agentId>. */
const AGENT_PATH_PREFIX = '/agent/';
/** SPIFFE path of spire-agent, the parent of every agent entry (infra/spire/bootstrap.sh). */
const PARENT_PATH = '/spire/agent/x509pop/spire-agent';
/** Selector type agent-worker passes to the Delegated Identity API. */
const SELECTOR_TYPE = 'magnet';
/** Selector value prefix: `agent:<agentId>`. */
const SELECTOR_VALUE_PREFIX = 'agent:';
/** SPIRE_SERVER_ADDRESS prefix selecting the server's Unix admin socket. */
const UNIX_PREFIX = 'unix://';
/** grpc status codes of a batch result (google.rpc.Code). */
const CODE_OK = 0;
const CODE_NOT_FOUND = 5;
const CODE_ALREADY_EXISTS = 6;
/**
 * Upper bound of one SPIRE Entry API operation. Well under the 30s activity timeout
 * (workflows/task-workflow.ts) so a hung server degrades buildContext instead of failing the task.
 */
export const SPIRE_CALL_TIMEOUT_MS = 5000;

/** A SPIRE batch result status. */
interface ResultStatus {
  id?: string;
  status?: { code: number; message: string } | undefined;
}

interface SpiffeId {
  trustDomain: string;
  path: string;
}

/** The slice of the SPIRE server Entry API (spire.api.server.entry.v1.Entry) this module calls. */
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

/** Registers and removes the SPIRE entry that lets an agent's SVID be issued. */
export interface SpireEntries {
  /** Idempotent: an entry that already exists is success. */
  ensureAgentEntry(agentId: string): Promise<void>;
  /** A missing entry is success. */
  removeAgentEntry(agentId: string): Promise<void>;
}

const agentSpiffeId = (agentId: string): SpiffeId => ({
  trustDomain: TRUST_DOMAIN,
  path: `${AGENT_PATH_PREFIX}${agentId}`,
});

/** Throws unless every result is OK or one of the tolerated codes. */
function assertResults(op: string, results: ResultStatus[], tolerated: readonly number[]): void {
  for (const { status } of results) {
    const code = status?.code ?? CODE_OK;
    if (code !== CODE_OK && !tolerated.includes(code)) {
      throw new Error(`spire ${op} failed (code ${String(code)}): ${status?.message ?? ''}`);
    }
  }
}

/** Rejects with a timeout error when `op` has not settled within SPIRE_CALL_TIMEOUT_MS. */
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

/** Create the agent's entry; an identical existing one is success. */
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

/** Delete every entry of the agent's SPIFFE ID; none, or already gone, is success. */
async function deleteEntries(client: SpireEntryClient, agentId: string): Promise<boolean> {
  const { entries } = await client.listEntries({ filter: { bySpiffeId: agentSpiffeId(agentId) } });
  if (entries.length === 0) return false;
  const { results } = await client.batchDeleteEntry({ ids: entries.map((e) => e.id) });
  assertResults('delete entry', results, [CODE_NOT_FOUND]);
  return true;
}

/**
 * One in-flight call per agent: a call made while another for the same agent is running shares
 * its outcome (success or failure). Nothing is kept once the call settles, so the next call runs
 * `op` again.
 */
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

/**
 * SPIRE entry registration over an Entry API client.
 * @param deps - the Entry API client and the logger.
 * @returns ensure/remove operations; ensure calls the server every time (overlapping ensures of
 *   one agent share one call), so an entry the server lost is recreated.
 */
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

/** Entry API client over the server's Unix admin socket (`unix:///path`) or an http(s) URL. */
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

/**
 * SPIRE entries from configuration; a no-op (logged once) when SPIRE_SERVER_ADDRESS is unset.
 * @param config - holds the optional SPIRE_SERVER_ADDRESS.
 * @param logger - service logger.
 */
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

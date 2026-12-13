import { create } from '@bufbuild/protobuf';
import { createClient } from '@connectrpc/connect';
import type { Transport } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { ActionKind, ActionRequestSchema, PolicyGuard } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { canonicalize } from './jcs.js';
import type { AgentSvid, SvidSource } from './spire-svids.js';

/** mTLS material for the Guard connection. */
export interface GuardTls {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

/** Options for {@link createGuardClient}. `transport` overrides TLS (tests). */
export interface GuardClientOptions {
  url: string;
  tls?: GuardTls;
  transport?: Transport;
}

/** An action the agent proposes to the Guard. */
export interface ProposeInput {
  requestId?: string;
  taskId: string;
  agentId: string;
  definitionVersion: string;
  toolRef: string;
  arguments: unknown;
  destination: string;
  credentialHandle: string;
  taint?: string[];
  /** Display-only origin as JSON text; the Guard stores it and never reads it for a decision. */
  originJson?: string;
  justification?: string;
  /** True for routine runs: the Guard denies high-risk actions. */
  unattended?: boolean;
}

/** The exec whose secret windows end: the task it ran in and the id its window was opened under. */
export interface CloseSecretWindowsInput {
  taskId: string;
  /** The request id the exec was proposed under (the Guard opens its window under it). */
  execId: string;
}

/** Client for the Policy Guard. */
export interface GuardClient {
  proposeAction(input: ProposeInput): Promise<ActionOutcome>;
  /**
   * End the open secret windows of one exec of the calling agent (#45). Idempotent: a window
   * already closed, or none, answers 0. A window is only ever closed here, never opened.
   * @returns how many windows this call closed.
   */
  closeSecretWindows(input: CloseSecretWindowsInput): Promise<number>;
  /** The Guard's destination gate mode, as it spells it. */
  getGateMode(): Promise<string>;
}

/** Deadline of one gate mode read: a step waits on it. */
export const GATE_MODE_TIMEOUT_MS = 5_000;
/** Deadline of one secret-window close: it runs when an exec ends, so it must not hold the step. */
export const CLOSE_TIMEOUT_MS = 5_000;
/** Max per-agent Guard clients kept in the LRU cache. */
export const MAX_CACHED_GUARD_CLIENTS = 64;
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Options for {@link createAgentGuardClients}. */
export interface AgentGuardOptions {
  url: string;
  ca: string | Buffer;
  /** Directory holding `<agentId>.crt` and `<agentId>.key`. */
  dir: string;
  maxCached?: number;
  /** Test seam: builds a client from loaded TLS material. */
  create?: (options: GuardClientOptions) => GuardClient;
}

function loadAgentTls(dir: string, agentId: string, ca: string | Buffer): GuardTls {
  try {
    return {
      cert: readFileSync(join(dir, `${agentId}.crt`)),
      key: readFileSync(join(dir, `${agentId}.key`)),
      ca,
    };
  } catch {
    throw ApplicationFailure.nonRetryable(
      `Guard SVID for agent ${agentId} is missing or unreadable`,
      WORKER_FAILURE_TYPES.missingAgentSvid,
    );
  }
}

/** Options for {@link createSpireAgentGuardClients}. */
export interface SpireAgentGuardOptions {
  url: string;
  ca: string | Buffer;
  /** Per-agent SVIDs from spire-agent's Delegated Identity API. */
  svids: Pick<SvidSource, 'svidFor'>;
  maxCached?: number;
  /** Test seam: builds a client from the agent's TLS material. */
  create?: (options: GuardClientOptions) => GuardClient;
}

/** Resolver that validates the agent id and keeps built clients in a bounded LRU. */
function cachedPerAgent(
  max: number,
  build: (agentId: string) => GuardClient,
): (agentId: string) => GuardClient {
  const cache = new Map<string, GuardClient>();
  return (agentId) => {
    if (!ULID_PATTERN.test(agentId)) {
      throw ApplicationFailure.nonRetryable('invalid agent id', 'InvalidAgentId');
    }
    const hit = cache.get(agentId);
    if (hit !== undefined) {
      cache.delete(agentId);
      cache.set(agentId, hit);
      return hit;
    }
    const client = build(agentId);
    cache.set(agentId, client);
    if (cache.size > max) cache.delete(cache.keys().next().value as string);
    return client;
  };
}

/**
 * Build a per-agent Guard client resolver (mTLS identity = the agent's SVID).
 * @param options - Guard URL, CA, SVID directory.
 * @returns guardClientFor(agentId), caching clients in a bounded LRU.
 */
export function createAgentGuardClients(
  options: AgentGuardOptions,
): (agentId: string) => GuardClient {
  const make = options.create ?? createGuardClient;
  return cachedPerAgent(options.maxCached ?? MAX_CACHED_GUARD_CLIENTS, (agentId) =>
    make({ url: options.url, tls: loadAgentTls(options.dir, agentId, options.ca) }),
  );
}

/** Guard client presenting the agent's current SPIRE SVID; rebuilt when the SVID rotates. */
function spireBackedClient(options: SpireAgentGuardOptions, agentId: string): GuardClient {
  const make = options.create ?? createGuardClient;
  let built: { svid: AgentSvid; client: GuardClient } | undefined;
  const current = async (): Promise<GuardClient> => {
    const svid = await options.svids.svidFor(agentId);
    if (built?.svid !== svid) {
      const tls = { cert: svid.cert, key: svid.key, ca: options.ca };
      built = { svid, client: make({ url: options.url, tls }) };
    }
    return built.client;
  };
  return {
    proposeAction: async (input) => (await current()).proposeAction(input),
    closeSecretWindows: async (input) => (await current()).closeSecretWindows(input),
    getGateMode: async () => (await current()).getGateMode(),
  };
}

/**
 * Build a per-agent Guard client resolver whose mTLS identity is the agent's SPIRE SVID. The
 * SVID is fetched on each proposal (missing: non-retryable `MissingAgentSvid` after a bounded
 * wait), so rotation takes effect on the next call.
 * @param options - Guard URL, CA, SVID source.
 * @returns guardClientFor(agentId), caching clients in a bounded LRU.
 */
export function createSpireAgentGuardClients(
  options: SpireAgentGuardOptions,
): (agentId: string) => GuardClient {
  return cachedPerAgent(options.maxCached ?? MAX_CACHED_GUARD_CLIENTS, (agentId) =>
    spireBackedClient(options, agentId),
  );
}

/** Temporal activity id when inside an activity, else undefined. */
function activityId(): string | undefined {
  try {
    return Context.current().info.activityId;
  } catch {
    return undefined;
  }
}

function resolveRequestId(supplied: string | undefined): string {
  // An explicit id wins: one activity may propose several actions (and resume must reuse ids).
  const id = supplied !== undefined && supplied !== '' ? supplied : activityId();
  if (id === undefined || id === '') throw new Error('requestId is required outside an activity');
  return id;
}

function buildTransport(options: GuardClientOptions): Transport {
  if (options.transport !== undefined) return options.transport;
  const { tls } = options;
  if (tls === undefined) throw new Error('Guard TLS material is required');
  // Without https: Node's HTTP/2 client would speak plaintext h2c and skip mTLS.
  if (new URL(options.url).protocol !== 'https:') throw new Error('Guard URL must be https');
  return createGrpcTransport({
    baseUrl: options.url,
    nodeOptions: { cert: tls.cert, key: tls.key, ca: tls.ca },
  });
}

/**
 * Create a Guard client. Errors propagate (no fallback) so Temporal retries. Connector, computer
 * and files request ids are deterministic per task, round, ordinal and action, so a retry
 * re-proposes under the same id and the Guard replays its recorded decision; send_agent_message
 * and non-object inputs use a fresh id. Arguments and justification are never logged.
 * @param options - Guard URL and mTLS material (or an injected transport).
 * @returns a client exposing proposeAction, closeSecretWindows and getGateMode.
 */
export function createGuardClient(options: GuardClientOptions): GuardClient {
  const rpc = createClient(PolicyGuard, buildTransport(options));
  return {
    // async so a missing request id rejects rather than throwing synchronously.
    proposeAction: async (input) => rpc.proposeAction(proposalOf(input)),
    closeSecretWindows: async ({ taskId, execId }) =>
      (await rpc.closeSecretWindows({ taskId, execId }, { timeoutMs: CLOSE_TIMEOUT_MS })).closed,
    getGateMode: async () =>
      (await rpc.getGateMode({}, { timeoutMs: GATE_MODE_TIMEOUT_MS })).gateMode,
  };
}

/** The wire request of a proposal; the arguments go as JCS bytes. */
function proposalOf(input: ProposeInput) {
  return create(ActionRequestSchema, {
    requestId: resolveRequestId(input.requestId),
    taskId: input.taskId,
    agentId: input.agentId,
    definitionVersion: input.definitionVersion,
    kind: ActionKind.TOOL_CALL,
    toolRef: input.toolRef,
    arguments: canonicalize(input.arguments),
    destination: input.destination,
    credentialHandle: input.credentialHandle,
    taint: input.taint ?? [],
    originJson: input.originJson,
    justification: input.justification ?? '',
    unattended: input.unattended ?? false,
  });
}

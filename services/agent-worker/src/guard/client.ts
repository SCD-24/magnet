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
  justification?: string;
  /** True for routine runs: the Guard denies high-risk actions. */
  unattended?: boolean;
}

/** Client for the Policy Guard. */
export interface GuardClient {
  proposeAction(input: ProposeInput): Promise<ActionOutcome>;
}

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

/**
 * Build a per-agent Guard client resolver (mTLS identity = the agent's SVID).
 * @param options - Guard URL, CA, SVID directory.
 * @returns guardClientFor(agentId), caching clients in a bounded LRU.
 */
export function createAgentGuardClients(
  options: AgentGuardOptions,
): (agentId: string) => GuardClient {
  const max = options.maxCached ?? MAX_CACHED_GUARD_CLIENTS;
  const make = options.create ?? createGuardClient;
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
    const tls = loadAgentTls(options.dir, agentId, options.ca);
    const client = make({ url: options.url, tls });
    cache.set(agentId, client);
    if (cache.size > max) cache.delete(cache.keys().next().value as string);
    return client;
  };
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
 * Create a Guard client. Errors propagate (no fallback) so Temporal retries
 * with the same request id. Arguments and justification are never logged.
 * @param options - Guard URL and mTLS material (or an injected transport).
 * @returns a client exposing proposeAction.
 */
export function createGuardClient(options: GuardClientOptions): GuardClient {
  const rpc = createClient(PolicyGuard, buildTransport(options));
  return {
    // async so a missing request id rejects rather than throwing synchronously.
    proposeAction: async (input) =>
      rpc.proposeAction(
        create(ActionRequestSchema, {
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
          justification: input.justification ?? '',
          unattended: input.unattended ?? false,
        }),
      ),
  };
}

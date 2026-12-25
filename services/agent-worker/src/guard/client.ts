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
import { canonicalize } from '@magnet/runtime-contracts';
import type { AgentSvid, SvidSource } from './spire-svids.js';

export interface GuardTls {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

export interface GuardClientOptions {
  url: string;
  tls?: GuardTls;
  transport?: Transport;
}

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
  originJson?: string;
  justification?: string;
  unattended?: boolean;
}

export interface CloseSecretWindowsInput {
  taskId: string;
  execId: string;
}

export interface GuardClient {
  proposeAction(input: ProposeInput): Promise<ActionOutcome>;
  closeSecretWindows(input: CloseSecretWindowsInput): Promise<number>;
  getGateMode(): Promise<string>;
}

export const GATE_MODE_TIMEOUT_MS = 5_000;
export const CLOSE_TIMEOUT_MS = 5_000;
export const MAX_CACHED_GUARD_CLIENTS = 64;
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export interface AgentGuardOptions {
  url: string;
  ca: string | Buffer;
  dir: string;
  maxCached?: number;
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

export interface SpireAgentGuardOptions {
  url: string;
  ca: string | Buffer;
  svids: Pick<SvidSource, 'svidFor'>;
  maxCached?: number;
  create?: (options: GuardClientOptions) => GuardClient;
}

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

export function createAgentGuardClients(
  options: AgentGuardOptions,
): (agentId: string) => GuardClient {
  const make = options.create ?? createGuardClient;
  return cachedPerAgent(options.maxCached ?? MAX_CACHED_GUARD_CLIENTS, (agentId) =>
    make({ url: options.url, tls: loadAgentTls(options.dir, agentId, options.ca) }),
  );
}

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

export function createSpireAgentGuardClients(
  options: SpireAgentGuardOptions,
): (agentId: string) => GuardClient {
  return cachedPerAgent(options.maxCached ?? MAX_CACHED_GUARD_CLIENTS, (agentId) =>
    spireBackedClient(options, agentId),
  );
}

function activityId(): string | undefined {
  try {
    return Context.current().info.activityId;
  } catch {
    return undefined;
  }
}

function resolveRequestId(supplied: string | undefined): string {
  const id = supplied !== undefined && supplied !== '' ? supplied : activityId();
  if (id === undefined || id === '') throw new Error('requestId is required outside an activity');
  return id;
}

function buildTransport(options: GuardClientOptions): Transport {
  if (options.transport !== undefined) return options.transport;
  const { tls } = options;
  if (tls === undefined) throw new Error('Guard TLS material is required');
  if (new URL(options.url).protocol !== 'https:') throw new Error('Guard URL must be https');
  return createGrpcTransport({
    baseUrl: options.url,
    nodeOptions: { cert: tls.cert, key: tls.key, ca: tls.ca },
  });
}

export function createGuardClient(options: GuardClientOptions): GuardClient {
  const rpc = createClient(PolicyGuard, buildTransport(options));
  return {
    proposeAction: async (input) => rpc.proposeAction(proposalOf(input)),
    closeSecretWindows: async ({ taskId, execId }) =>
      (await rpc.closeSecretWindows({ taskId, execId }, { timeoutMs: CLOSE_TIMEOUT_MS })).closed,
    getGateMode: async () =>
      (await rpc.getGateMode({}, { timeoutMs: GATE_MODE_TIMEOUT_MS })).gateMode,
  };
}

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

import { Code, ConnectError } from '@connectrpc/connect';
import { VerifyRunState } from '@magnet/guard-proto';
import type { GrpcClients } from './runtime-clients.js';

export type ComputerPlanRunClient = Pick<
  NonNullable<GrpcClients['computer']>,
  'startVerifyRun' | 'getVerifyRun' | 'stopVerifyRun' | 'getRepoFacts'
>;

export const PLAN_RUN_TIMEOUT_MS = 30_000;

export const PLAN_RUN_REPO_FACTS_TIMEOUT_MS = 300_000;

export type PlanRunState = 'queued' | 'running' | 'done' | 'lost' | 'unknown';

export interface PlanRunSetup {
  command: string;
  timeoutS: number;
  expectedScriptSha256: string;
}

export interface PlanRunCheck extends PlanRunSetup {
  id: string;
  reportPath: string;
}

export interface PlanRunRef {
  userId: string;
  agentId: string;
  runId: string;
}

export interface PlanRunStartRequest extends PlanRunRef {
  repoPath: string;
  commitSha: string;
  setup?: PlanRunSetup;
  checks: PlanRunCheck[];
  cacheSeed: string;
  resolveOnly: boolean;
}

export interface PlanRunResult {
  id: string;
  exitCode: number;
  durationMs: number;
  outputTail: string;
  timedOut: boolean;
  ran: boolean;
  scriptText: string;
  scriptSha256: string;
  scriptChanged: boolean;
  report: Uint8Array;
  reportTruncated: boolean;
}

export interface PlanRunStatus {
  state: PlanRunState;
  setup?: PlanRunResult;
  results: PlanRunResult[];
  stopped: boolean;
  error: string;
}

export interface RepoFactsRequest {
  userId: string;
  agentId: string;
  repoPath: string;
  branch: string;
  baseSha: string;
  baseRef: string;
  wantChanges: boolean;
  wantSecrets: boolean;
  ancestorShas: string[];
}

export interface RepoFacts {
  headSha: string;
  baseIsAncestor: boolean;
  remoteBaseSha: string;
  baseOnRemoteBase: boolean;
  changesBaseSha: string;
  changesJson: string;
  changesExit: number;
  secretsJson: string;
  secretsExit: number;
  originUrl: string;
  ancestors: boolean[];
}

export interface PlanRunClient {
  repoFacts(req: RepoFactsRequest): Promise<RepoFacts>;
  start(req: PlanRunStartRequest): Promise<{ state: PlanRunState }>;
  get(req: PlanRunRef): Promise<PlanRunStatus>;
  stop(req: PlanRunRef): Promise<void>;
}

export class PlanRunRefused extends Error {
  constructor(readonly code: string) {
    super(`plan run refused: ${code}`);
    this.name = 'PlanRunRefused';
  }
}

export class PlanRunBusy extends Error {
  constructor(readonly code: string) {
    super(`plan run busy: ${code}`);
    this.name = 'PlanRunBusy';
  }
}

const BUSY_CODES: ReadonlySet<string> = new Set(['repo_facts_busy', 'vm_not_ready', 'vm_busy']);

const REFUSAL_CODES: ReadonlySet<string> = new Set([
  'vm_image_outdated',
  'verify_refused',
  'verify_setup_needs_vsock',
  'repo_refused',
  'repo_no_git',
  'repo_git_failed',
  'repo_grafts',
  'repo_too_large',
  'verify_queue_full',
  'caller_not_allowed',
  'agent_not_owned',
]);

const UNKNOWN_REFUSAL = 'refused';
const TIMED_OUT = 'verify_timed_out';
const INVALID = 'invalid';

const STATES: Readonly<Partial<Record<VerifyRunState, PlanRunState>>> = {
  [VerifyRunState.QUEUED]: 'queued',
  [VerifyRunState.RUNNING]: 'running',
  [VerifyRunState.DONE]: 'done',
  [VerifyRunState.LOST]: 'lost',
  [VerifyRunState.UNKNOWN]: 'unknown',
};

function classified(error: ConnectError): Error | undefined {
  const { code, rawMessage } = error;
  const busy = code === Code.ResourceExhausted || code === Code.Unavailable;
  if (busy && BUSY_CODES.has(rawMessage)) return new PlanRunBusy(rawMessage);
  if (code === Code.DeadlineExceeded) return new PlanRunRefused(TIMED_OUT);
  if (code === Code.InvalidArgument) return new PlanRunRefused(INVALID);
  const refused =
    code === Code.FailedPrecondition ||
    code === Code.ResourceExhausted ||
    code === Code.PermissionDenied;
  if (!refused) return undefined;
  return new PlanRunRefused(REFUSAL_CODES.has(rawMessage) ? rawMessage : UNKNOWN_REFUSAL);
}

async function classify<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw (error instanceof ConnectError ? classified(error) : undefined) ?? error;
  }
}

function stateOf(value: VerifyRunState): PlanRunState {
  const state = STATES[value];
  if (state === undefined) throw new Error(`verify run: unspecified state ${String(value)}`);
  return state;
}

type ProtoResult = Awaited<ReturnType<ComputerPlanRunClient['getVerifyRun']>>['results'][number];

function resultOf(r: ProtoResult): PlanRunResult {
  const { id, exitCode, outputTail, timedOut, ran, scriptText, scriptSha256 } = r;
  const { scriptChanged, report, reportTruncated } = r;
  const durationMs = Number(r.durationMs);
  return {
    ...{ id, exitCode, durationMs, outputTail, timedOut, ran },
    ...{ scriptText, scriptSha256, scriptChanged, report, reportTruncated },
  };
}

type ProtoStatus = Awaited<ReturnType<ComputerPlanRunClient['getVerifyRun']>>;

function statusOf(res: ProtoStatus): PlanRunStatus {
  const { stopped, error } = res;
  const setup = res.setup === undefined ? {} : { setup: resultOf(res.setup) };
  return {
    state: stateOf(res.state),
    ...setup,
    results: res.results.map(resultOf),
    stopped,
    error,
  };
}

type ProtoFacts = Awaited<ReturnType<ComputerPlanRunClient['getRepoFacts']>>;

function factsOf(f: ProtoFacts): RepoFacts {
  const { headSha, baseIsAncestor, remoteBaseSha, baseOnRemoteBase, changesBaseSha } = f;
  const { changesJson, changesExit, secretsJson, secretsExit, originUrl } = f;
  return {
    ...{ headSha, baseIsAncestor, remoteBaseSha, baseOnRemoteBase, changesBaseSha },
    ...{ changesJson, changesExit, secretsJson, secretsExit, originUrl },
    ancestors: [...f.ancestors],
  };
}

export function createPlanRunClient(computer: ComputerPlanRunClient): PlanRunClient {
  const short = { timeoutMs: PLAN_RUN_TIMEOUT_MS };
  return {
    repoFacts: async (req) => {
      const call = computer.getRepoFacts(req, { timeoutMs: PLAN_RUN_REPO_FACTS_TIMEOUT_MS });
      return factsOf(await classify(call));
    },
    start: async (req) => {
      const res = await classify(computer.startVerifyRun(req, short));
      return { state: stateOf(res.state) };
    },
    get: async (req) => statusOf(await classify(computer.getVerifyRun(req, short))),
    stop: async (req) => {
      await classify(computer.stopVerifyRun(req, short));
    },
  };
}

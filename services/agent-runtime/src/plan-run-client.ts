import { Code, ConnectError } from '@connectrpc/connect';
import { VerifyRunState } from '@magnet/guard-proto';
import type { GrpcClients } from './runtime-clients.js';

/** The slice of the computer-runtime client the plan runs need. */
export type ComputerPlanRunClient = Pick<
  NonNullable<GrpcClients['computer']>,
  'startVerifyRun' | 'getVerifyRun' | 'stopVerifyRun' | 'getRepoFacts'
>;

/** Deadline of StartVerifyRun, GetVerifyRun and StopVerifyRun. */
export const PLAN_RUN_TIMEOUT_MS = 30_000;

/** Deadline of GetRepoFacts: the VM builds a trusted stage and runs the change and secret scans. */
export const PLAN_RUN_REPO_FACTS_TIMEOUT_MS = 300_000;

/** Where a verify run stands in the VM. */
export type PlanRunState = 'queued' | 'running' | 'done' | 'lost' | 'unknown';

/** The setup command of a run. */
export interface PlanRunSetup {
  command: string;
  timeoutS: number;
  expectedScriptSha256: string;
}

/** One check of a run. */
export interface PlanRunCheck extends PlanRunSetup {
  id: string;
  reportPath: string;
}

/** Identifies one run of one agent. */
export interface PlanRunRef {
  userId: string;
  agentId: string;
  runId: string;
}

/** The request that starts a run (idempotent on `runId`). */
export interface PlanRunStartRequest extends PlanRunRef {
  repoPath: string;
  commitSha: string;
  setup?: PlanRunSetup;
  checks: PlanRunCheck[];
  cacheSeed: string;
  resolveOnly: boolean;
}

/** How one command of a run ended. */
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

/** A run's state and the results so far. */
export interface PlanRunStatus {
  state: PlanRunState;
  setup?: PlanRunResult;
  results: PlanRunResult[];
  stopped: boolean;
  error: string;
}

/** The request for the facts of one repository. */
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

/** The VM daemon's facts about one repository. */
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

/** The plan-run operations over the Computer RPC. */
export interface PlanRunClient {
  repoFacts(req: RepoFactsRequest): Promise<RepoFacts>;
  start(req: PlanRunStartRequest): Promise<{ state: PlanRunState }>;
  get(req: PlanRunRef): Promise<PlanRunStatus>;
  stop(req: PlanRunRef): Promise<void>;
}

/** A refusal that a retry would not change; `code` is a fixed contract code. */
export class PlanRunRefused extends Error {
  constructor(readonly code: string) {
    super(`plan run refused: ${code}`);
    this.name = 'PlanRunRefused';
  }
}

/** A refusal that holds only for now (a busy or waking VM); the caller retries, bounded. */
export class PlanRunBusy extends Error {
  constructor(readonly code: string) {
    super(`plan run busy: ${code}`);
    this.name = 'PlanRunBusy';
  }
}

const BUSY_CODES: ReadonlySet<string> = new Set(['repo_facts_busy', 'vm_not_ready', 'vm_busy']);

/** The refusal messages of the Computer RPC contract; any other refusal is 'refused'. */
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

/** The error as PlanRunBusy or PlanRunRefused when it is one; undefined for any other. */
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

/** The call's answer, or its error as a plan-run class; any other error as it is, to retry. */
async function classify<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw (error instanceof ConnectError ? classified(error) : undefined) ?? error;
  }
}

/** A proto state by name; UNSPECIFIED or an unknown value is an error. */
function stateOf(value: VerifyRunState): PlanRunState {
  const state = STATES[value];
  if (state === undefined) throw new Error(`verify run: unspecified state ${String(value)}`);
  return state;
}

type ProtoResult = Awaited<ReturnType<ComputerPlanRunClient['getVerifyRun']>>['results'][number];

/** One command's result; the int64 duration becomes a number so the answer is plain JSON. */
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

/** A run's status as a plain object. */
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

/** The facts as a plain object, without the message's type marker; the list is copied. */
function factsOf(f: ProtoFacts): RepoFacts {
  const { headSha, baseIsAncestor, remoteBaseSha, baseOnRemoteBase, changesBaseSha } = f;
  const { changesJson, changesExit, secretsJson, secretsExit, originUrl } = f;
  return {
    ...{ headSha, baseIsAncestor, remoteBaseSha, baseOnRemoteBase, changesBaseSha },
    ...{ changesJson, changesExit, secretsJson, secretsExit, originUrl },
    ancestors: [...f.ancestors],
  };
}

/**
 * The plan-run operations over the Computer RPC. A FAILED_PRECONDITION, RESOURCE_EXHAUSTED,
 * DEADLINE_EXCEEDED, INVALID_ARGUMENT or PERMISSION_DENIED answer is thrown as PlanRunRefused
 * (code: the contract's message, 'verify_timed_out' or 'invalid'), except `repo_facts_busy`,
 * `vm_not_ready` and `vm_busy`, which are PlanRunBusy; every other error is thrown as it is.
 * Nothing is logged: a command, path, script, output or report never leaves the client.
 * @param computer - the computer-runtime client.
 * @returns the PlanRunClient the plan activities use.
 */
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

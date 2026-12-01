import { z } from 'zod';
import { canonicalize } from './action-hash.js';
import { IANA_TLDS } from './routine-grant-tlds.js';
import { ulid } from './ulid.js';

/**
 * The per-routine grant of #860 section 1: what an unattended run of one routine may start,
 * decided by the user in advance. This file is the contract and the pure coverage check only; no
 * store, route or Guard stage uses it yet, so nothing is enforced by it today (#860 F3).
 *
 * The grant covers the three ways a routine task can run a program: `start_program`, `exec` and
 * `run_job`. A grant that named only `start_program` would leave the shell open (F3), so every
 * entry names its action, and an action with no entry is refused.
 *
 * What an exact match does and does not fence: the entry pins the command text and the options
 * that change what the text runs against (`cwd`, `net`, the display mode) and caps how long it
 * may run. It does not pin the content of a file the text names (`bash ~/job.sh`, `make report`):
 * the agent's uid can rewrite such a file in an earlier step, so grant self-contained commands.
 * `ports` and `hosts` are not read by {@link routineGrantCovers}; the computer runtime and the
 * egress proxy must enforce them. `limits` other than `wall_clock_s` likewise belong to the
 * runtime.
 *
 * The grant is bound to the routine's spec, not only its prompt: {@link routineSpecHash} covers
 * the agent, the kind, the event filter and the prompt, so changing any of them voids the grant.
 * The cron schedule, the timezone and the delivery are not in the hash.
 */

/** Longest a grant lives, in seconds (30 days, as the proposal says). */
export const ROUTINE_GRANT_MAX_TTL_S = 2_592_000;
/** Most command entries one grant lists. */
export const ROUTINE_GRANT_MAX_COMMANDS = 32;
/** Longest command text an entry names, in characters. */
export const ROUTINE_GRANT_COMMAND_MAX = 4096;
/** Most hosts and most ports one grant lists. */
export const ROUTINE_GRANT_MAX_HOSTS = 32;
export const ROUTINE_GRANT_MAX_PORTS = 16;

/** The computer actions a grant can cover. Anything else is never covered. */
export const ROUTINE_GRANT_ACTIONS = ['start_program', 'exec', 'run_job'] as const;
export type RoutineGrantAction = (typeof ROUTINE_GRANT_ACTIONS)[number];

/**
 * Computer actions that run a command and that no grant can name: root is never given to an
 * unattended run, whatever the user says.
 */
export const ROUTINE_GRANT_NEVER = ['exec_root'] as const;

/**
 * Whether the program gets a hidden display of its own (`display`, the tool's `display: true`) or
 * none. `exec` and `run_job` run with `none`. The user's real desktop (`desktop: true`) is not a
 * mode: no grant can allow it for an unattended run, because a signed-in browser may be open there
 * (#860 F2). {@link routineGrantCovers} refuses it.
 */
export const ROUTINE_GRANT_MODES = ['none', 'display'] as const;
export type RoutineGrantMode = (typeof ROUTINE_GRANT_MODES)[number];

/** The loopback ports the computer tool lets a program listen on. */
export const ROUTINE_GRANT_PORT_MIN = 41_000;
export const ROUTINE_GRANT_PORT_MAX = 48_999;

/** What an `exec` runs for at most is its `timeout_s` (1..600, the seed's bounds). */
export const ROUTINE_GRANT_EXEC_TIMEOUT_MAX_S = 600;

/** What `run_job` runs for when `minutes` is left out; the seed's `minutes` description says 30. */
export const ROUTINE_GRANT_RUN_JOB_DEFAULT_MINUTES = 30;

const SECONDS_PER_MINUTE = 60;
/** A `run_job` runs 120 minutes at most (the seed's `minutes` maximum). */
const RUN_JOB_MINUTES_MAX = 120;
const WALL_CLOCK_S_MAX = RUN_JOB_MINUTES_MAX * SECONDS_PER_MINUTE;
const CPU_CORES_MAX = 4;
const CPU_S_MAX = WALL_CLOCK_S_MAX * CPU_CORES_MAX;
const MEMORY_MIB_MAX = 16_384;
const PROCESSES_MAX = 512;
/** Characters a `~/` folder path may have (the seed's `cwd`). */
const CWD_MAX = 1026;
const HEX_RADIX = 16;
const HEX_BYTE_DIGITS = 2;
const HOST_MAX = 253;
/** A bare label (`metadata`, `localhost`) is a name inside a network. */
const HOST_MIN_LABELS = 2;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Names that resolve inside a network, never on the public internet. */
const PRIVATE_HOST_SUFFIXES = [
  'localhost',
  'local',
  'localdomain',
  'internal',
  'intranet',
  'lan',
  'arpa',
  // Kubernetes service names: `kubernetes.default.svc`, `redis.svc`.
  'svc',
];

/**
 * An exact public host name: dotted labels of 1 to 63 characters, a top-level label that is in
 * the IANA root zone, so no IP literal in any spelling (`127.0.0.1`, `0x7f.1`, `2130706433`), and no
 * name that only resolves inside a network (`localhost`, `*.internal`, `*.local`). No wildcard,
 * scheme, port or path. The enforcer still applies the egress denylist after the grant.
 */
export function isGrantableHost(host: string): boolean {
  if (host.length > HOST_MAX) return false;
  const labels = host.split('.');
  if (labels.length < HOST_MIN_LABELS) return false;
  if (!labels.every((l) => HOST_LABEL.test(l))) return false;
  // The last label must be a TLD of the IANA root zone: no IP literal in any spelling (`127`, `0x7f`
  // are no TLD), and no short in-cluster name (`postgres.default`, `minio.magnet-system`, `foo.test`).
  if (!IANA_TLDS.has(labels[labels.length - 1] ?? '')) return false;
  return !PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The parts of a routine whose change voids its grant, as the routine record names them. */
export interface RoutineSpec {
  agent_id: string;
  kind: 'schedule' | 'event';
  /** The event routine's filter; `null` or left out for a schedule routine. */
  event_filter?: Record<string, unknown> | null | undefined;
  prompt: string;
}

/**
 * The `spec_hash` of a routine: lowercase hex SHA-256 over the UTF-8 bytes of the RFC 8785 (JCS)
 * form of `{agent_id, kind, event_filter, prompt}`, the same canonical form and WebCrypto digest
 * as the Action Hash ({@link canonicalize}). Strings are hashed as given: no Unicode
 * normalisation, no trimming, so a prompt that differs by one code point or one space hashes
 * differently. A missing `event_filter` is `null`. Key order in the filter does not matter (JCS
 * sorts it). Throws `TypeError` for a lone surrogate or a value JSON cannot hold.
 * @param spec - the routine's agent, kind, event filter and prompt.
 */
export async function routineSpecHash(spec: RoutineSpec): Promise<string> {
  const bytes = canonicalize({
    agent_id: spec.agent_id,
    kind: spec.kind,
    event_filter: spec.event_filter ?? null,
    prompt: spec.prompt,
  });
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(HEX_RADIX).padStart(HEX_BYTE_DIGITS, '0'),
  ).join('');
}

/** A folder of the home directory, `~/...`, with no `..` segment. */
const homeFolder = z
  .string()
  .max(CWD_MAX)
  .regex(/^~\//)
  .refine((p) => !p.split('/').includes('..'), { message: 'no .. segment' });

/**
 * One command a grant allows: the exact text, how it runs, and the ports it may listen on.
 * `cwd`, `net` and `safe` are compared exactly with the call's: an entry without `cwd` runs in the
 * home folder only, one without `net` has no network, and one without `safe` is not a safe run.
 */
export const routineGrantCommandSchema = z
  .object({
    action: z.enum(ROUTINE_GRANT_ACTIONS, {
      error: (issue) =>
        issue.input === 'exec_root'
          ? 'root is never granted to an unattended run; use start_program, exec or run_job'
          : 'action must be start_program, exec or run_job',
    }),
    /** Compared as exact text; no pattern, no prefix. */
    command: z.string().min(1).max(ROUTINE_GRANT_COMMAND_MAX),
    mode: z.enum(ROUTINE_GRANT_MODES, {
      error: (issue) =>
        issue.input === 'desktop'
          ? 'the real desktop is never granted; use none (no screen) or display (a hidden screen)'
          : 'mode must be none (no screen) or display (a hidden screen)',
    }),
    /** Loopback ports a started program may listen on; empty for none. */
    ports: z
      .array(z.number().int().min(ROUTINE_GRANT_PORT_MIN).max(ROUTINE_GRANT_PORT_MAX))
      .max(ROUTINE_GRANT_MAX_PORTS),
    /** Folder the command runs in; `exec` and `run_job` only. Omitted means the home folder. */
    cwd: homeFolder.optional(),
    /** `registries` lets the command reach the package registries; `exec` and `run_job` only. */
    net: z.literal('registries').optional(),
    /** A safe `exec` (no network, a throwaway copy of `cwd`); `exec` only. Omitted means not safe. */
    safe: z.literal(true).optional(),
  })
  .strict()
  .refine((c) => c.action === 'start_program' || (c.mode === 'none' && c.ports.length === 0), {
    message: 'exec and run_job run with mode none and no ports',
  })
  .refine(
    (c) =>
      c.action !== 'start_program' ||
      (c.cwd === undefined && c.net === undefined && c.safe === undefined),
    { message: 'start_program has no cwd, no net and no safe' },
  )
  .refine((c) => c.safe === undefined || c.action === 'exec', {
    message: 'only exec can be a safe run',
  })
  .refine((c) => c.safe === undefined || (c.cwd !== undefined && c.net === undefined), {
    message: 'a safe run needs a cwd and has no net',
  });

/**
 * Caps of everything a granted routine run starts. {@link routineGrantCovers} checks only
 * `wall_clock_s` (against `run_job` minutes, `exec` `timeout_s` and `keep_awake_minutes`); the rest
 * is for the runtime.
 */
export const routineGrantLimitsSchema = z
  .object({
    wall_clock_s: z.number().int().min(1).max(WALL_CLOCK_S_MAX),
    cpu_s: z.number().int().min(1).max(CPU_S_MAX),
    memory_mib: z.number().int().min(1).max(MEMORY_MIB_MAX),
    processes: z.number().int().min(1).max(PROCESSES_MAX),
  })
  .strict();

/** One routine's grant. The user writes it while present; no agent tool writes it. */
export const routineGrantSchema = z
  .object({
    routine_id: ulid,
    /** {@link routineSpecHash} of the routine when the user granted; an edited spec voids the grant. */
    spec_hash: z.string().regex(SHA256_HEX),
    /** Epoch seconds. The issuing server sets it to now; never take it from a client or an agent. */
    created_at: z.number().int().nonnegative(),
    /** Epoch seconds; at most {@link ROUTINE_GRANT_MAX_TTL_S} after `created_at`. */
    expires_at: z.number().int().positive(),
    commands: z.array(routineGrantCommandSchema).min(1).max(ROUTINE_GRANT_MAX_COMMANDS),
    /** Hosts a granted program may reach, exact public names only (see {@link isGrantableHost}). */
    hosts: z
      .array(
        z.string().refine(isGrantableHost, {
          message: 'a host is an exact public name: no IP address, wildcard or private name',
        }),
      )
      .max(ROUTINE_GRANT_MAX_HOSTS),
    limits: routineGrantLimitsSchema,
  })
  .strict()
  .refine((g) => g.expires_at > g.created_at, { message: 'expires_at must follow created_at' })
  .refine((g) => g.expires_at - g.created_at <= ROUTINE_GRANT_MAX_TTL_S, {
    message: 'a grant lives at most 30 days',
  });

export type RoutineGrantCommand = z.infer<typeof routineGrantCommandSchema>;
export type RoutineGrant = z.infer<typeof routineGrantSchema>;
export type RoutineGrantLimits = z.infer<typeof routineGrantLimitsSchema>;

/** The call a routine task proposes, as far as the grant judges it. */
export interface RoutineGrantCall {
  routineId: string;
  /** {@link routineSpecHash} of the routine as it is now. */
  specHash: string;
  action: string;
  command: string;
  /** `start_program` with `display: true` (a hidden display); false for every other call. */
  display: boolean;
  /** `start_program` with `desktop: true` (the real desktop); never covered. */
  desktop: boolean;
  /** `exec` and `run_job` only: the `cwd` argument as given; undefined when left out. */
  cwd?: string | undefined;
  /** `exec` and `run_job` only: the `net` argument as given; undefined when left out. */
  net?: string | undefined;
  /** `exec` only: the `safe` argument as given; undefined or false is not a safe run. */
  safe?: boolean | undefined;
  /** `exec` only: the `timeout_s` argument; undefined when left out (the call is malformed). */
  timeoutS?: number | undefined;
  /** `run_job` only: the `minutes` argument; undefined when left out (the default applies). */
  minutes?: number | undefined;
  /** `start_program` only: the `keep_awake_minutes` argument; undefined when left out. */
  keepAwakeMinutes?: number | undefined;
}

/** Why a grant does not cover a call; a closed list, the reason a refusal carries. */
export type RoutineGrantRefusal =
  | 'grant_routine_mismatch'
  | 'grant_spec_changed'
  | 'grant_expired'
  | 'grant_not_yet_valid'
  | 'grant_action_not_covered'
  | 'grant_command_not_granted'
  | 'grant_limit_exceeded';

export type RoutineGrantVerdict = { ok: true } | { ok: false; reason: RoutineGrantRefusal };

/**
 * Whether `grant` covers `call` at `nowS` (epoch seconds). Fail closed: the first failing check
 * names the refusal. An action outside {@link ROUTINE_GRANT_ACTIONS} (root included) and the real
 * desktop are never covered. The entry must match the action, the command text, the display mode,
 * `cwd`, `net` and `safe` exactly, and an option the action does not take refuses the call. Then
 * `exec` `timeout_s` (required), `run_job` minutes (the default when left out) and
 * `keep_awake_minutes` must fit in `limits.wall_clock_s`.
 * @param grant - a parsed grant.
 * @param call - the proposed call.
 * @param nowS - decision time, epoch seconds.
 */
export function routineGrantCovers(
  grant: RoutineGrant,
  call: RoutineGrantCall,
  nowS: number,
): RoutineGrantVerdict {
  if (grant.routine_id !== call.routineId) return refuse('grant_routine_mismatch');
  if (grant.spec_hash !== call.specHash) return refuse('grant_spec_changed');
  if (nowS < grant.created_at) return refuse('grant_not_yet_valid');
  if (nowS >= grant.expires_at) return refuse('grant_expired');
  if (!(ROUTINE_GRANT_ACTIONS as readonly string[]).includes(call.action) || call.desktop) {
    return refuse('grant_action_not_covered');
  }
  if (!takesOnlyItsOptions(call)) return refuse('grant_command_not_granted');
  if (!grant.commands.some((c) => entryCovers(c, call))) return refuse('grant_command_not_granted');
  return fitsWallClock(grant, call) ? { ok: true } : refuse('grant_limit_exceeded');
}

/** Whether one entry names the call's action, text, display mode, `cwd`, `net` and `safe`. */
function entryCovers(c: RoutineGrantCommand, call: RoutineGrantCall): boolean {
  const mode: RoutineGrantMode = call.display ? 'display' : 'none';
  return (
    c.action === call.action &&
    c.command === call.command &&
    c.mode === mode &&
    c.cwd === call.cwd &&
    c.net === call.net &&
    (c.safe ?? false) === (call.safe ?? false)
  );
}

/**
 * `cwd` and `net` belong to exec and run_job, `safe` and `timeout_s` to exec, `minutes` to
 * run_job, keep-awake to start_program.
 */
function takesOnlyItsOptions(call: RoutineGrantCall): boolean {
  const shell = call.action === 'exec' || call.action === 'run_job';
  if (!shell && (call.cwd !== undefined || call.net !== undefined)) return false;
  if (call.action !== 'exec' && (call.safe !== undefined || call.timeoutS !== undefined)) {
    return false;
  }
  if (call.action !== 'run_job' && call.minutes !== undefined) return false;
  if (call.action !== 'start_program' && call.keepAwakeMinutes !== undefined) return false;
  if (call.action !== 'start_program' && call.display) return false;
  return true;
}

function fitsWallClock(grant: RoutineGrant, call: RoutineGrantCall): boolean {
  const fits = (minutes: number): boolean =>
    Number.isInteger(minutes) &&
    minutes >= 1 &&
    minutes * SECONDS_PER_MINUTE <= grant.limits.wall_clock_s;
  if (call.action === 'exec') {
    const t = call.timeoutS;
    return (
      t !== undefined &&
      Number.isInteger(t) &&
      t >= 1 &&
      t <= ROUTINE_GRANT_EXEC_TIMEOUT_MAX_S &&
      t <= grant.limits.wall_clock_s
    );
  }
  if (call.action === 'run_job') return fits(call.minutes ?? ROUTINE_GRANT_RUN_JOB_DEFAULT_MINUTES);
  if (call.action === 'start_program' && call.keepAwakeMinutes !== undefined) {
    return fits(call.keepAwakeMinutes);
  }
  return true;
}

function refuse(reason: RoutineGrantRefusal): RoutineGrantVerdict {
  return { ok: false, reason };
}

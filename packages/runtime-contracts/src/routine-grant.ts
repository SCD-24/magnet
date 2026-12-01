import { z } from 'zod';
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
/** An exact host name or IP literal: no wildcard, no scheme, no port, no path. */
const EXACT_HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A folder of the home directory, `~/...`, with no `..` segment. */
const homeFolder = z
  .string()
  .max(CWD_MAX)
  .regex(/^~\//)
  .refine((p) => !p.split('/').includes('..'), { message: 'no .. segment' });

/**
 * One command a grant allows: the exact text, how it runs, and the ports it may listen on.
 * `cwd` and `net` are compared exactly with the call's: an entry without `cwd` runs in the home
 * folder only, and one without `net` has no network.
 */
export const routineGrantCommandSchema = z
  .object({
    action: z.enum(ROUTINE_GRANT_ACTIONS),
    /** Compared as exact text; no pattern, no prefix. */
    command: z.string().min(1).max(ROUTINE_GRANT_COMMAND_MAX),
    mode: z.enum(ROUTINE_GRANT_MODES),
    /** Loopback ports a started program may listen on; empty for none. */
    ports: z
      .array(z.number().int().min(ROUTINE_GRANT_PORT_MIN).max(ROUTINE_GRANT_PORT_MAX))
      .max(ROUTINE_GRANT_MAX_PORTS),
    /** Folder the command runs in; `exec` and `run_job` only. Omitted means the home folder. */
    cwd: homeFolder.optional(),
    /** `registries` lets the command reach the package registries; `exec` and `run_job` only. */
    net: z.literal('registries').optional(),
  })
  .strict()
  .refine((c) => c.action === 'start_program' || (c.mode === 'none' && c.ports.length === 0), {
    message: 'exec and run_job run with mode none and no ports',
  })
  .refine((c) => c.action !== 'start_program' || (c.cwd === undefined && c.net === undefined), {
    message: 'start_program has no cwd and no net',
  });

/**
 * Caps of everything a granted routine run starts. {@link routineGrantCovers} checks only
 * `wall_clock_s` (against `run_job` minutes and `keep_awake_minutes`); the rest is for the runtime.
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
    /** SHA-256 (hex) of the routine prompt when the user granted; an edited prompt voids the grant. */
    prompt_hash: z.string().regex(SHA256_HEX),
    /** Epoch seconds. */
    created_at: z.number().int().nonnegative(),
    /** Epoch seconds; at most {@link ROUTINE_GRANT_MAX_TTL_S} after `created_at`. */
    expires_at: z.number().int().positive(),
    commands: z.array(routineGrantCommandSchema).min(1).max(ROUTINE_GRANT_MAX_COMMANDS),
    /** Hosts a granted program may reach, exact names only (no `*`). */
    hosts: z.array(z.string().regex(EXACT_HOST)).max(ROUTINE_GRANT_MAX_HOSTS),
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
  /** SHA-256 (hex) of the routine prompt as it is now. */
  promptHash: string;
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
  /** `run_job` only: the `minutes` argument; undefined when left out (the default applies). */
  minutes?: number | undefined;
  /** `start_program` only: the `keep_awake_minutes` argument; undefined when left out. */
  keepAwakeMinutes?: number | undefined;
}

/** Why a grant does not cover a call; a closed list, the reason a refusal carries. */
export type RoutineGrantRefusal =
  | 'grant_routine_mismatch'
  | 'grant_prompt_changed'
  | 'grant_expired'
  | 'grant_action_not_covered'
  | 'grant_command_not_granted'
  | 'grant_limit_exceeded';

export type RoutineGrantVerdict = { ok: true } | { ok: false; reason: RoutineGrantRefusal };

/**
 * Whether `grant` covers `call` at `nowS` (epoch seconds). Fail closed: the first failing check
 * names the refusal. An action outside {@link ROUTINE_GRANT_ACTIONS} (root included) and the real
 * desktop are never covered. The entry must match the action, the command text, the display mode,
 * `cwd` and `net` exactly, and an option the action does not take refuses the call. Then
 * `run_job` minutes (the default when left out) and `keep_awake_minutes` must fit in
 * `limits.wall_clock_s`.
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
  if (grant.prompt_hash !== call.promptHash) return refuse('grant_prompt_changed');
  if (nowS >= grant.expires_at || nowS < grant.created_at) return refuse('grant_expired');
  if (!(ROUTINE_GRANT_ACTIONS as readonly string[]).includes(call.action) || call.desktop) {
    return refuse('grant_action_not_covered');
  }
  if (!takesOnlyItsOptions(call)) return refuse('grant_command_not_granted');
  const mode: RoutineGrantMode = call.display ? 'display' : 'none';
  const covered = grant.commands.some(
    (c) =>
      c.action === call.action &&
      c.command === call.command &&
      c.mode === mode &&
      c.cwd === call.cwd &&
      c.net === call.net,
  );
  if (!covered) return refuse('grant_command_not_granted');
  return fitsWallClock(grant, call) ? { ok: true } : refuse('grant_limit_exceeded');
}

/** `cwd` and `net` belong to exec and run_job, `minutes` to run_job, keep-awake to start_program. */
function takesOnlyItsOptions(call: RoutineGrantCall): boolean {
  const shell = call.action === 'exec' || call.action === 'run_job';
  if (!shell && (call.cwd !== undefined || call.net !== undefined)) return false;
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
  if (call.action === 'run_job') return fits(call.minutes ?? ROUTINE_GRANT_RUN_JOB_DEFAULT_MINUTES);
  if (call.action === 'start_program' && call.keepAwakeMinutes !== undefined) {
    return fits(call.keepAwakeMinutes);
  }
  return true;
}

function refuse(reason: RoutineGrantRefusal): RoutineGrantVerdict {
  return { ok: false, reason };
}

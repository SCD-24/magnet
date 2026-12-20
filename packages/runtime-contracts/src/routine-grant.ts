import { z } from 'zod';
import { canonicalize } from './action-hash.js';
import { IANA_TLDS } from './routine-grant-tlds.js';
import { ulid } from './ulid.js';

export const ROUTINE_GRANT_MAX_TTL_S = 2_592_000;
export const ROUTINE_GRANT_MAX_COMMANDS = 32;
export const ROUTINE_GRANT_COMMAND_MAX = 4096;
export const ROUTINE_GRANT_MAX_HOSTS = 32;
export const ROUTINE_GRANT_MAX_PORTS = 16;

export const ROUTINE_GRANT_ACTIONS = ['start_program', 'exec', 'run_job'] as const;
export type RoutineGrantAction = (typeof ROUTINE_GRANT_ACTIONS)[number];

export const ROUTINE_GRANT_NEVER = ['exec_root'] as const;

export const ROUTINE_GRANT_MODES = ['none', 'display'] as const;
export type RoutineGrantMode = (typeof ROUTINE_GRANT_MODES)[number];

export const ROUTINE_GRANT_PORT_MIN = 41_000;
export const ROUTINE_GRANT_PORT_MAX = 48_999;

export const ROUTINE_GRANT_EXEC_TIMEOUT_MAX_S = 600;

export const ROUTINE_GRANT_RUN_JOB_DEFAULT_MINUTES = 30;

const SECONDS_PER_MINUTE = 60;
const RUN_JOB_MINUTES_MAX = 120;
const WALL_CLOCK_S_MAX = RUN_JOB_MINUTES_MAX * SECONDS_PER_MINUTE;
const CPU_CORES_MAX = 4;
const CPU_S_MAX = WALL_CLOCK_S_MAX * CPU_CORES_MAX;
const MEMORY_MIB_MAX = 16_384;
const PROCESSES_MAX = 512;
const CWD_MAX = 1026;
const HEX_RADIX = 16;
const HEX_BYTE_DIGITS = 2;
const HOST_MAX = 253;
const HOST_MIN_LABELS = 2;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const PRIVATE_HOST_SUFFIXES = [
  'localhost',
  'local',
  'localdomain',
  'internal',
  'intranet',
  'lan',
  'arpa',
  'svc',
];

export function isGrantableHost(host: string): boolean {
  if (host.length > HOST_MAX) return false;
  const labels = host.split('.');
  if (labels.length < HOST_MIN_LABELS) return false;
  if (!labels.every((l) => HOST_LABEL.test(l))) return false;
  if (!IANA_TLDS.has(labels[labels.length - 1] ?? '')) return false;
  return !PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SECRET_NAME = /^[a-z0-9-]{1,40}$/;

export interface RoutineSpec {
  agent_id: string;
  kind: 'schedule' | 'event';
  event_filter?: Record<string, unknown> | null | undefined;
  prompt: string;
}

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

const homeFolder = z
  .string()
  .max(CWD_MAX)
  .regex(/^~\//)
  .refine((p) => !p.split('/').includes('..'), { message: 'no .. segment' });

export const routineGrantCommandSchema = z
  .object({
    action: z.enum(ROUTINE_GRANT_ACTIONS, {
      error: (issue) =>
        issue.input === 'exec_root'
          ? 'root is never granted to an unattended run; use start_program, exec or run_job'
          : 'action must be start_program, exec or run_job',
    }),
    command: z.string().min(1).max(ROUTINE_GRANT_COMMAND_MAX),
    mode: z.enum(ROUTINE_GRANT_MODES, {
      error: (issue) =>
        issue.input === 'desktop'
          ? 'the real desktop is never granted; use none (no screen) or display (a hidden screen)'
          : 'mode must be none (no screen) or display (a hidden screen)',
    }),
    ports: z
      .array(z.number().int().min(ROUTINE_GRANT_PORT_MIN).max(ROUTINE_GRANT_PORT_MAX))
      .max(ROUTINE_GRANT_MAX_PORTS),
    cwd: homeFolder.optional(),
    net: z.literal('registries').optional(),
    safe: z.literal(true).optional(),
    with_secret: z.string().regex(SECRET_NAME).optional(),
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
  .refine((c) => c.with_secret === undefined || c.action === 'exec', {
    message: 'only exec can carry a secret',
  })
  .refine((c) => c.safe === undefined || (c.cwd !== undefined && c.net === undefined), {
    message: 'a safe run needs a cwd and has no net',
  });

export const routineGrantLimitsSchema = z
  .object({
    wall_clock_s: z.number().int().min(1).max(WALL_CLOCK_S_MAX),
    cpu_s: z.number().int().min(1).max(CPU_S_MAX),
    memory_mib: z.number().int().min(1).max(MEMORY_MIB_MAX),
    processes: z.number().int().min(1).max(PROCESSES_MAX),
  })
  .strict();

export const routineGrantSchema = z
  .object({
    routine_id: ulid,
    spec_hash: z.string().regex(SHA256_HEX),
    created_at: z.number().int().nonnegative(),
    expires_at: z.number().int().positive(),
    commands: z.array(routineGrantCommandSchema).min(1).max(ROUTINE_GRANT_MAX_COMMANDS),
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

export interface RoutineGrantCall {
  routineId: string;
  specHash: string;
  action: string;
  command: string;
  display: boolean;
  desktop: boolean;
  cwd?: string | undefined;
  net?: string | undefined;
  safe?: boolean | undefined;
  withSecret?: string | undefined;
  timeoutS?: number | undefined;
  minutes?: number | undefined;
  keepAwakeMinutes?: number | undefined;
}

export type RoutineGrantRefusal =
  | 'grant_routine_mismatch'
  | 'grant_spec_changed'
  | 'grant_expired'
  | 'grant_not_yet_valid'
  | 'grant_action_not_covered'
  | 'grant_command_not_granted'
  | 'grant_limit_exceeded';

export type RoutineGrantVerdict = { ok: true } | { ok: false; reason: RoutineGrantRefusal };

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

function entryCovers(c: RoutineGrantCommand, call: RoutineGrantCall): boolean {
  const mode: RoutineGrantMode = call.display ? 'display' : 'none';
  return (
    c.action === call.action &&
    c.command === call.command &&
    c.mode === mode &&
    c.cwd === call.cwd &&
    c.net === call.net &&
    (c.safe ?? false) === (call.safe ?? false) &&
    c.with_secret === call.withSecret
  );
}

function takesOnlyItsOptions(call: RoutineGrantCall): boolean {
  const shell = call.action === 'exec' || call.action === 'run_job';
  if (!shell && (call.cwd !== undefined || call.net !== undefined)) return false;
  if (call.action !== 'exec' && (call.safe !== undefined || call.timeoutS !== undefined)) {
    return false;
  }
  if (call.action !== 'exec' && call.withSecret !== undefined) return false;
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

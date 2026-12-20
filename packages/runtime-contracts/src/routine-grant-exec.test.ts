import { describe, expect, it } from 'vitest';
import {
  routineGrantCovers,
  routineGrantSchema,
  type RoutineGrant,
  type RoutineGrantCall,
} from './routine-grant.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const NOW = 1_800_000_000;

function grant(over: Record<string, unknown> = {}): unknown {
  return {
    routine_id: ULID,
    spec_hash: 'a'.repeat(64),
    created_at: NOW - 10,
    expires_at: NOW + 3600,
    hosts: [],
    limits: { wall_clock_s: 3600, cpu_s: 3600, memory_mib: 512, processes: 32 },
    commands: [{ action: 'exec', command: 'ls', mode: 'none', ports: [] }],
    ...over,
  };
}

const parsed = (over: Record<string, unknown> = {}): RoutineGrant =>
  routineGrantSchema.parse(grant(over));

function call(over: Partial<RoutineGrantCall> = {}): RoutineGrantCall {
  return {
    routineId: ULID,
    specHash: 'a'.repeat(64),
    action: 'exec',
    command: 'ls',
    display: false,
    desktop: false,
    timeoutS: 60,
    ...over,
  };
}

describe('exec safe and timeout_s', () => {
  const execGrant = (extra: Record<string, unknown>, limit = 3600) =>
    parsed({
      limits: { wall_clock_s: limit, cpu_s: 600, memory_mib: 512, processes: 32 },
      commands: [{ action: 'exec', command: 'ls', mode: 'none', ports: [], ...extra }],
    });
  const notGranted = { ok: false, reason: 'grant_command_not_granted' };

  it('binds safe: an entry without it is not a safe run, and a safe entry is exact', () => {
    const plain = execGrant({ cwd: '~/p' });
    const safe = execGrant({ cwd: '~/p', safe: true });
    const run = (g: RoutineGrant, over: Partial<RoutineGrantCall>) =>
      routineGrantCovers(g, call({ command: 'ls', cwd: '~/p', ...over }), NOW);
    expect(run(plain, {})).toEqual({ ok: true });
    expect(run(plain, { safe: false })).toEqual({ ok: true });
    expect(run(plain, { safe: true })).toEqual(notGranted);
    expect(run(safe, { safe: true })).toEqual({ ok: true });
    expect(run(safe, {})).toEqual(notGranted);
    expect(run(safe, { safe: false })).toEqual(notGranted);
  });

  it('lets only an exec with a folder and no net be a safe entry', () => {
    const entry = (over: Record<string, unknown>) =>
      routineGrantSchema.safeParse(
        grant({ commands: [{ action: 'exec', command: 'x', mode: 'none', ports: [], ...over }] }),
      ).success;
    expect(entry({ safe: true, cwd: '~/p' })).toBe(true);
    expect(entry({ safe: true })).toBe(false);
    expect(entry({ safe: true, cwd: '~/p', net: 'registries' })).toBe(false);
    expect(entry({ safe: false, cwd: '~/p' })).toBe(false);
    expect(entry({ safe: true, cwd: '~/p', action: 'run_job' })).toBe(false);
    expect(entry({ safe: true, cwd: '~/p', action: 'start_program' })).toBe(false);
  });

  it('refuses safe on run_job and start_program calls', () => {
    const g = parsed();
    expect(
      routineGrantCovers(g, call({ action: 'run_job', command: 'cargo test', safe: true }), NOW),
    ).toEqual(notGranted);
    expect(
      routineGrantCovers(
        g,
        call({ action: 'start_program', command: 'open-browser', display: true, safe: false }),
        NOW,
      ),
    ).toEqual(notGranted);
  });

  it('lets only an exec entry name a secret, by a valid secret name', () => {
    const entry = (over: Record<string, unknown>) =>
      routineGrantSchema.safeParse(
        grant({ commands: [{ action: 'exec', command: 'x', mode: 'none', ports: [], ...over }] }),
      ).success;
    expect(entry({ with_secret: 'magnet-gh-pat' })).toBe(true);
    expect(entry({ with_secret: 'a'.repeat(40) })).toBe(true);
    expect(entry({ with_secret: 'a'.repeat(41) })).toBe(false);
    for (const bad of ['', 'Upper', 'has space', 'under_score', 7, null]) {
      expect(entry({ with_secret: bad }), String(bad)).toBe(false);
    }
    expect(entry({ with_secret: 'magnet-gh-pat', action: 'run_job' })).toBe(false);
    expect(entry({ with_secret: 'magnet-gh-pat', action: 'start_program' })).toBe(false);
  });

  it('binds with_secret exactly: neither side may have one the other lacks', () => {
    const named = execGrant({ with_secret: 'magnet-gh-pat' });
    const plain = execGrant({});
    const run = (g: RoutineGrant, withSecret?: string) =>
      routineGrantCovers(g, call({ command: 'ls', withSecret }), NOW);
    expect(run(named, 'magnet-gh-pat')).toEqual({ ok: true });
    expect(run(named, 'other-secret')).toEqual(notGranted);
    expect(run(named)).toEqual(notGranted);
    expect(run(plain)).toEqual({ ok: true });
    expect(run(plain, 'magnet-gh-pat')).toEqual(notGranted);
  });

  it('refuses with_secret on run_job and start_program calls', () => {
    const g = parsed();
    expect(
      routineGrantCovers(
        g,
        call({ action: 'run_job', command: 'cargo test', withSecret: 'magnet-gh-pat' }),
        NOW,
      ),
    ).toEqual(notGranted);
    expect(
      routineGrantCovers(
        g,
        call({
          action: 'start_program',
          command: 'open-browser',
          display: true,
          withSecret: 'magnet-gh-pat',
        }),
        NOW,
      ),
    ).toEqual(notGranted);
  });

  it('caps exec timeout_s at 600 and at the wall-clock limit, and requires it', () => {
    const over = { ok: false, reason: 'grant_limit_exceeded' };
    const run = (g: RoutineGrant, timeoutS?: number) =>
      routineGrantCovers(g, call({ command: 'ls', timeoutS }), NOW);
    expect(run(execGrant({}), 600)).toEqual({ ok: true });
    expect(run(execGrant({}), 601)).toEqual(over);
    expect(run(execGrant({}), 0)).toEqual(over);
    expect(run(execGrant({}), 1.5)).toEqual(over);
    expect(run(execGrant({}), Number.NaN)).toEqual(over);
    expect(run(execGrant({}))).toEqual(over);
    expect(run(execGrant({}, 120), 120)).toEqual({ ok: true });
    expect(run(execGrant({}, 120), 121)).toEqual(over);
  });

  it('refuses timeout_s on run_job and start_program calls', () => {
    const g = parsed();
    expect(
      routineGrantCovers(g, call({ action: 'run_job', command: 'cargo test', timeoutS: 5 }), NOW),
    ).toEqual(notGranted);
  });
});

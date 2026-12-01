import { describe, expect, it } from 'vitest';
import * as contracts from './index.js';
import {
  ROUTINE_GRANT_ACTIONS,
  ROUTINE_GRANT_MAX_TTL_S,
  ROUTINE_GRANT_NEVER,
  routineGrantCovers,
  routineGrantSchema,
  type RoutineGrant,
  type RoutineGrantCall,
} from './routine-grant.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER_ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const HASH = 'a'.repeat(64);
const NOW = 1_800_000_000;

function grant(over: Record<string, unknown> = {}): unknown {
  return {
    routine_id: ULID,
    spec_hash: HASH,
    created_at: NOW - 10,
    expires_at: NOW + 3600,
    hosts: ['example.com'],
    limits: { wall_clock_s: 3600, cpu_s: 3600, memory_mib: 512, processes: 32 },
    commands: [
      { action: 'start_program', command: 'open-browser', mode: 'display', ports: [] },
      { action: 'exec', command: 'ls -la', mode: 'none', ports: [] },
      { action: 'run_job', command: 'cargo test', mode: 'none', ports: [] },
    ],
    ...over,
  };
}

const parsed = (over: Record<string, unknown> = {}): RoutineGrant =>
  routineGrantSchema.parse(grant(over));

function call(over: Partial<RoutineGrantCall> = {}): RoutineGrantCall {
  return {
    routineId: ULID,
    specHash: HASH,
    action: 'exec',
    command: 'ls -la',
    display: false,
    desktop: false,
    // Only an `exec` carries `timeout_s`.
    timeoutS: (over.action ?? 'exec') === 'exec' ? 60 : undefined,
    ...over,
  };
}

describe('routine grant contract (#860 F3)', () => {
  it('is exported from the package index', () => {
    expect(contracts.routineGrantCovers).toBe(routineGrantCovers);
    expect(contracts.routineGrantSchema).toBe(routineGrantSchema);
  });

  it('covers start_program, exec and run_job, each by its own entry', () => {
    const g = parsed();
    expect(routineGrantCovers(g, call(), NOW)).toEqual({ ok: true });
    expect(routineGrantCovers(g, call({ action: 'run_job', command: 'cargo test' }), NOW)).toEqual({
      ok: true,
    });
    expect(
      routineGrantCovers(
        g,
        call({ action: 'start_program', command: 'open-browser', display: true }),
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('does not let a start_program entry cover the same text as exec or run_job', () => {
    const g = parsed({
      commands: [{ action: 'start_program', command: 'open-browser', mode: 'none', ports: [] }],
    });
    for (const action of ['exec', 'run_job']) {
      expect(routineGrantCovers(g, call({ action, command: 'open-browser' }), NOW)).toEqual({
        ok: false,
        reason: 'grant_command_not_granted',
      });
    }
  });

  it('compares the command as exact text: no prefix, no trailing text, no case folding', () => {
    const g = parsed();
    for (const command of ['ls', 'ls -la; id', 'ls -la ', 'LS -LA', 'ls  -la']) {
      expect(routineGrantCovers(g, call({ command }), NOW)).toEqual({
        ok: false,
        reason: 'grant_command_not_granted',
      });
    }
  });

  it('keeps the hidden-display and the no-display start apart', () => {
    const g = parsed();
    expect(
      routineGrantCovers(g, call({ action: 'start_program', command: 'open-browser' }), NOW),
    ).toEqual({ ok: false, reason: 'grant_command_not_granted' });
    expect(routineGrantCovers(g, call({ display: true }), NOW)).toEqual({
      ok: false,
      reason: 'grant_command_not_granted',
    });
  });

  it('never covers the real desktop, even with a display entry for the same text (N1)', () => {
    const g = parsed();
    const start = { action: 'start_program', command: 'open-browser' };
    for (const display of [true, false]) {
      expect(routineGrantCovers(g, call({ ...start, display, desktop: true }), NOW)).toEqual({
        ok: false,
        reason: 'grant_action_not_covered',
      });
    }
    expect(
      routineGrantSchema.safeParse(grant({ commands: [{ ...start, mode: 'desktop', ports: [] }] }))
        .success,
    ).toBe(false);
  });

  it('never covers an action outside the three, even one whose text matches', () => {
    const g = parsed();
    for (const action of [
      ...ROUTINE_GRANT_NEVER,
      'install_packages',
      'read_page',
      'click',
      '',
      'EXEC',
    ]) {
      expect(routineGrantCovers(g, call({ action }), NOW)).toEqual({
        ok: false,
        reason: 'grant_action_not_covered',
      });
    }
    expect([...ROUTINE_GRANT_ACTIONS]).toEqual(['start_program', 'exec', 'run_job']);
    expect([...ROUTINE_GRANT_NEVER]).toEqual(['exec_root']);
    for (const action of ROUTINE_GRANT_NEVER) {
      expect(ROUTINE_GRANT_ACTIONS as readonly string[]).not.toContain(action);
      expect(
        routineGrantSchema.safeParse(
          grant({ commands: [{ action, command: 'apt update', mode: 'none', ports: [] }] }),
        ).success,
      ).toBe(false);
    }
  });

  it('refuses another routine, an edited spec and an expired or not-yet-valid grant', () => {
    const g = parsed();
    expect(routineGrantCovers(g, call({ routineId: OTHER_ULID }), NOW)).toEqual({
      ok: false,
      reason: 'grant_routine_mismatch',
    });
    expect(routineGrantCovers(g, call({ specHash: 'b'.repeat(64) }), NOW)).toEqual({
      ok: false,
      reason: 'grant_spec_changed',
    });
    const expiry = NOW + 3600;
    expect(routineGrantCovers(g, call(), expiry - 1)).toEqual({ ok: true });
    expect(routineGrantCovers(g, call(), expiry)).toEqual({ ok: false, reason: 'grant_expired' });
    expect(routineGrantCovers(g, call(), NOW - 11)).toEqual({
      ok: false,
      reason: 'grant_not_yet_valid',
    });
    expect(routineGrantCovers(g, call(), NOW - 10)).toEqual({ ok: true });
  });

  it('rejects a grant that lives past 30 days, ends before it starts, or has no commands', () => {
    const base = NOW - 10;
    expect(
      routineGrantSchema.safeParse(grant({ expires_at: base + ROUTINE_GRANT_MAX_TTL_S })).success,
    ).toBe(true);
    expect(
      routineGrantSchema.safeParse(grant({ expires_at: base + ROUTINE_GRANT_MAX_TTL_S + 1 }))
        .success,
    ).toBe(false);
    expect(routineGrantSchema.safeParse(grant({ expires_at: base })).success).toBe(false);
    expect(routineGrantSchema.safeParse(grant({ commands: [] })).success).toBe(false);
  });

  it('rejects wildcard or malformed hosts, bad ports, unknown keys and unknown actions', () => {
    const bad = (over: Record<string, unknown>) => routineGrantSchema.safeParse(grant(over));
    for (const host of ['*', '*.example.com', 'https://example.com', 'example.com:443', 'a/b']) {
      expect(bad({ hosts: [host] }).success, host).toBe(false);
    }
    for (const host of [
      'example.com',
      'api.example.co.uk',
      'xn--80ak6aa92e.com',
      'a-b.example.com',
    ]) {
      expect(bad({ hosts: [host] }).success, host).toBe(true);
    }
    const entry = (over: Record<string, unknown>) => ({
      action: 'start_program',
      command: 'srv',
      mode: 'none',
      ports: [],
      ...over,
    });
    expect(bad({ commands: [entry({ ports: [0] })] }).success).toBe(false);
    expect(bad({ commands: [entry({ ports: [40_999] })] }).success).toBe(false);
    expect(bad({ commands: [entry({ ports: [49_000] })] }).success).toBe(false);
    expect(bad({ commands: [entry({ ports: [41_000, 48_999] })] }).success).toBe(true);
    expect(bad({ commands: [entry({ ports: [65_536] })] }).success).toBe(false);
    expect(bad({ commands: [entry({ action: 'exec_root' })] }).success).toBe(false);
    expect(bad({ commands: [entry({ mode: 'desktop' })] }).success).toBe(false);
    expect(bad({ commands: [entry({ command: '' })] }).success).toBe(false);
    expect(bad({ extra: true }).success).toBe(false);
    expect(bad({ commands: [{ ...entry({}), extra: 1 }] }).success).toBe(false);
  });

  it('says why a root action or the real desktop is refused, and names the field', () => {
    const entry = { action: 'start_program', command: 'srv', mode: 'none', ports: [] };
    const first = (over: Record<string, unknown>): { path: string; message: string } => {
      const r = routineGrantSchema.safeParse(grant({ commands: [{ ...entry, ...over }] }));
      const issue = r.success ? undefined : r.error.issues[0];
      return { path: (issue?.path ?? []).join('.'), message: issue?.message ?? '' };
    };
    expect(first({ action: 'exec_root' })).toEqual({
      path: 'commands.0.action',
      message: 'root is never granted to an unattended run; use start_program, exec or run_job',
    });
    expect(first({ action: 'click' }).message).toBe(
      'action must be start_program, exec or run_job',
    );
    expect(first({ mode: 'desktop' })).toEqual({
      path: 'commands.0.mode',
      message:
        'the real desktop is never granted; use none (no screen) or display (a hidden screen)',
    });
    expect(first({ mode: 'x' }).message).toBe(
      'mode must be none (no screen) or display (a hidden screen)',
    );
  });

  it('lets only a started program hold the desktop or ports; exec and run_job run with none', () => {
    const shell = (action: string, over: Record<string, unknown>) =>
      routineGrantSchema.safeParse(
        grant({ commands: [{ action, command: 'x', mode: 'none', ports: [], ...over }] }),
      ).success;
    expect(shell('start_program', { mode: 'display', ports: [41_000] })).toBe(true);
    for (const action of ['exec', 'run_job']) {
      expect(shell(action, {})).toBe(true);
      expect(shell(action, { mode: 'display' })).toBe(false);
      expect(shell(action, { ports: [41_000] })).toBe(false);
    }
  });

  describe('options that change what the text runs (B1)', () => {
    const shellGrant = (extra: Record<string, unknown>, action = 'exec') =>
      parsed({
        commands: [{ action, command: './run.sh', mode: 'none', ports: [], ...extra }],
      });
    const shellCall = (over: Partial<RoutineGrantCall> = {}) =>
      call({ action: 'exec', command: './run.sh', ...over });
    const notGranted = { ok: false, reason: 'grant_command_not_granted' };

    it('matches cwd exactly; an entry with no cwd runs in the home folder only', () => {
      for (const action of ['exec', 'run_job']) {
        const home = shellGrant({}, action);
        expect(routineGrantCovers(home, shellCall({ action }), NOW)).toEqual({ ok: true });
        for (const cwd of ['~/evil', '~/', '~']) {
          expect(routineGrantCovers(home, shellCall({ action, cwd }), NOW), cwd).toEqual(
            notGranted,
          );
        }
        const pinned = shellGrant({ cwd: '~/jobs' }, action);
        expect(routineGrantCovers(pinned, shellCall({ action, cwd: '~/jobs' }), NOW)).toEqual({
          ok: true,
        });
        for (const cwd of [undefined, '~/jobs/', '~/jobs/sub', '~/Jobs', '~/jobs/../evil']) {
          expect(routineGrantCovers(pinned, shellCall({ action, cwd }), NOW), String(cwd)).toEqual(
            notGranted,
          );
        }
      }
    });

    it('binds net: an entry without it has no network, and the entry with it is exact', () => {
      for (const action of ['exec', 'run_job']) {
        const offline = shellGrant({}, action);
        expect(routineGrantCovers(offline, shellCall({ action, net: 'registries' }), NOW)).toEqual(
          notGranted,
        );
        const online = shellGrant({ net: 'registries' }, action);
        expect(routineGrantCovers(online, shellCall({ action, net: 'registries' }), NOW)).toEqual({
          ok: true,
        });
        expect(routineGrantCovers(online, shellCall({ action }), NOW)).toEqual(notGranted);
        expect(routineGrantCovers(online, shellCall({ action, net: 'any' }), NOW)).toEqual(
          notGranted,
        );
      }
    });

    it('refuses an option the action does not take', () => {
      const g = parsed();
      const start = { action: 'start_program', command: 'open-browser', display: true };
      expect(routineGrantCovers(g, call({ ...start, cwd: '~/x' }), NOW)).toEqual(notGranted);
      expect(routineGrantCovers(g, call({ ...start, net: 'registries' }), NOW)).toEqual(notGranted);
      expect(routineGrantCovers(g, call({ minutes: 1 }), NOW)).toEqual(notGranted);
      expect(routineGrantCovers(g, call({ keepAwakeMinutes: 10 }), NOW)).toEqual(notGranted);
      expect(
        routineGrantCovers(
          g,
          call({ action: 'run_job', command: 'cargo test', display: true }),
          NOW,
        ),
      ).toEqual(notGranted);
    });

    it('keeps cwd and net off a start_program entry', () => {
      const entry = { action: 'start_program', command: 'srv', mode: 'none', ports: [] };
      for (const extra of [{ cwd: '~/x' }, { net: 'registries' }]) {
        expect(
          routineGrantSchema.safeParse(grant({ commands: [{ ...entry, ...extra }] })).success,
        ).toBe(false);
      }
      for (const bad of ['/etc', '~', '~/a/../b', 'x'.repeat(1030)]) {
        expect(
          routineGrantSchema.safeParse(
            grant({ commands: [{ ...entry, action: 'exec', cwd: bad }] }),
          ).success,
          bad,
        ).toBe(false);
      }
    });

    it('caps run_job minutes at the wall-clock limit, the default included', () => {
      const job = (limit: number) =>
        parsed({
          limits: { wall_clock_s: limit, cpu_s: 600, memory_mib: 512, processes: 32 },
          commands: [{ action: 'run_job', command: 'cargo test', mode: 'none', ports: [] }],
        });
      const run = (g: RoutineGrant, minutes?: number) =>
        routineGrantCovers(g, call({ action: 'run_job', command: 'cargo test', minutes }), NOW);
      const over = { ok: false, reason: 'grant_limit_exceeded' };
      expect(run(job(600), 10)).toEqual({ ok: true });
      expect(run(job(600), 11)).toEqual(over);
      expect(run(job(600), 120)).toEqual(over);
      expect(run(job(600), 0)).toEqual(over);
      expect(run(job(600), 1.5)).toEqual(over);
      expect(run(job(600), Number.NaN)).toEqual(over);
      // minutes left out: the tool runs the job 30 minutes, so 10 minutes of grant is too little.
      expect(run(job(600))).toEqual(over);
      expect(run(job(1800))).toEqual({ ok: true });
      expect(run(job(1799))).toEqual(over);
    });

    it('caps keep_awake_minutes at the wall-clock limit', () => {
      const g = parsed({
        limits: { wall_clock_s: 1200, cpu_s: 600, memory_mib: 512, processes: 32 },
      });
      const start = (keepAwakeMinutes?: number) =>
        routineGrantCovers(
          g,
          call({
            action: 'start_program',
            command: 'open-browser',
            display: true,
            keepAwakeMinutes,
          }),
          NOW,
        );
      expect(start()).toEqual({ ok: true });
      expect(start(10)).toEqual({ ok: true });
      expect(start(20)).toEqual({ ok: true });
      expect(start(21)).toEqual({ ok: false, reason: 'grant_limit_exceeded' });
      expect(start(1440)).toEqual({ ok: false, reason: 'grant_limit_exceeded' });
      expect(start(0)).toEqual({ ok: false, reason: 'grant_limit_exceeded' });
    });
  });

  describe('limits', () => {
    const limits = { wall_clock_s: 600, cpu_s: 600, memory_mib: 512, processes: 32 };
    const parses = (l: unknown) => routineGrantSchema.safeParse(grant({ limits: l })).success;

    it('needs all four caps, bounded, with memory in MiB', () => {
      expect(parses(limits)).toBe(true);
      for (const key of Object.keys(limits)) {
        expect(parses({ ...limits, [key]: 0 }), `${key} 0`).toBe(false);
        expect(parses({ ...limits, [key]: 10_000_000 }), `${key} max`).toBe(false);
        expect(
          parses(Object.fromEntries(Object.entries(limits).filter(([k]) => k !== key))),
          `${key} missing`,
        ).toBe(false);
      }
      expect(parses({ ...limits, wall_clock_s: 7200 })).toBe(true);
      expect(parses({ ...limits, wall_clock_s: 7201 })).toBe(false);
      expect(parses({ wall_clock_s: 600, cpu_s: 600, memory_mb: 512, processes: 32 })).toBe(false);
      expect(routineGrantSchema.safeParse(grant({ limits: undefined })).success).toBe(false);
    });
  });
});

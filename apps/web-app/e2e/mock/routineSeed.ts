import { AGENT_A_ID, FIXED_TIME, fixtureId } from './ids.js';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const RUN_HOUR_UTC = 9;
const LONG_HISTORY = 25;
const SKIPPED_INDEX = 1;
const CREATED_AT = '2026-02-01T08:00:00.000Z';
/** Routines one user may own. */
export const ROUTINE_LIMIT = 20;
const FILLER_ID_BASE = 100;

export interface Run {
  task_id: string | null;
  status: string | null;
  started_at: string;
  finished_at: string | null;
  skipped: boolean;
  reason: string | null;
  thread_id: string | null;
}

export interface Stored {
  routine: Record<string, unknown> & { id: string; enabled: boolean; version: number };
  /** Next fire reported while the routine is enabled. */
  nextFire: string | null;
  runs: Run[];
}

interface Spec {
  n: number;
  name: string;
  kind: 'schedule' | 'event';
  cron: string | null;
  timezone: string;
  enabled: boolean;
  nextFire: string | null;
  runs: Run[];
}

function pastRun(index: number, status: string): Run {
  const started = new Date(Date.parse(FIXED_TIME) - (index + 1) * DAY_MS);
  started.setUTCHours(RUN_HOUR_UTC, 0, 0, 0);
  return {
    task_id: `task-${String(index)}`,
    status,
    started_at: started.toISOString(),
    finished_at: new Date(started.getTime() + MINUTE_MS).toISOString(),
    skipped: false,
    reason: null,
    thread_id: `thread-run-${String(index)}`,
  };
}

function skippedRun(index: number): Run {
  const run = pastRun(index, '');
  return {
    ...run,
    task_id: null,
    status: null,
    finished_at: null,
    skipped: true,
    reason: 'overlap',
    thread_id: null,
  };
}

function longHistory(): Run[] {
  return Array.from({ length: LONG_HISTORY }, (_, i) => {
    if (i === SKIPPED_INDEX) return skippedRun(i);
    return pastRun(i, i === 0 ? 'running' : 'completed');
  });
}

function build(spec: Spec): Stored {
  const { n, nextFire, runs, ...rest } = spec;
  const routine = {
    id: fixtureId('routine', n),
    agent_id: AGENT_A_ID,
    event_filter: spec.kind === 'event' ? { type: 'github.pull_request' } : null,
    prompt: `Run ${spec.name}`,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    version: 1,
    next_fire_at: spec.enabled ? nextFire : null,
    ...rest,
  };
  return { routine, nextFire, runs };
}

const SCHEDULE = { kind: 'schedule', enabled: true } as const;

function daily(): Stored {
  return build({
    ...SCHEDULE,
    n: 1,
    name: 'Morning digest',
    cron: '0 9 * * *',
    timezone: 'Europe/London',
    nextFire: '2026-03-05T09:00:00.000Z',
    runs: longHistory(),
  });
}

function weekdays(): Stored {
  return build({
    ...SCHEDULE,
    n: 2,
    name: 'Standup prep',
    cron: '30 8 * * 1-5',
    timezone: 'America/New_York',
    nextFire: '2026-03-05T13:30:00.000Z',
    runs: [pastRun(0, 'completed'), pastRun(1, 'failed')],
  });
}

function onEvent(): Stored {
  return build({
    n: 3,
    name: 'Triage new PRs',
    kind: 'event',
    cron: null,
    timezone: 'UTC',
    enabled: true,
    nextFire: null,
    runs: [pastRun(0, 'completed')],
  });
}

function paused(): Stored {
  return build({
    ...SCHEDULE,
    n: 4,
    name: 'Inbox sweep',
    enabled: false,
    cron: '0 */2 * * *',
    timezone: 'UTC',
    nextFire: '2026-03-04T10:00:00.000Z',
    runs: [],
  });
}

/** The routines every test starts with. */
export const seeded = (): Stored[] => [daily(), weekdays(), onEvent(), paused()];

/** The seeded routines padded with paused copies up to the per-user limit. */
export function full(): Stored[] {
  const extra = Array.from({ length: ROUTINE_LIMIT - seeded().length }, (_, i) =>
    build({
      ...SCHEDULE,
      n: FILLER_ID_BASE + i,
      name: `Filler ${String(i + 1)}`,
      enabled: false,
      cron: '0 7 * * *',
      timezone: 'UTC',
      nextFire: null,
      runs: [],
    }),
  );
  return [...seeded(), ...extra];
}

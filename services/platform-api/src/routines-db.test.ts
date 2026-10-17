/**
 * Routines API end to end over real Postgres RLS: CRUD round trip, timezone-aware next fire
 * time, optimistic concurrency, the per-user limit and cross-user isolation.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it. It runs in
 * the DB CI job.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scheduleBody, startRoutinesHarness } from './routines-harness.js';
import type { RoutinesHarness } from './routines-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const MAX_ROUTINES = 20;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const MISSING = '01J0000000000000000000ZZZZ';

interface RoutineJson {
  id: string;
  agent_id: string;
  name: string;
  cron: string | null;
  timezone: string;
  enabled: boolean;
  version: number;
  next_fire_at: string | null;
}

/** Local wall-clock hour and minute of an instant in a timezone. */
function localTime(iso: string, timeZone: string): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { hour: get('hour'), minute: get('minute') };
}

describe.skipIf(databaseUrl === undefined)('routines API (requires DATABASE_URL)', () => {
  let h: RoutinesHarness;

  beforeAll(async () => {
    h = await startRoutinesHarness(databaseUrl ?? '');
  });
  afterAll(async () => {
    await h.close();
  });

  const create = async (over: Record<string, unknown> = {}): Promise<RoutineJson> => {
    const res = await h.call('POST', `/v1/agents/${h.agentA}/routines`, 'a', scheduleBody(over));
    expect(res.status).toBe(HTTP_CREATED);
    return (await res.json()) as RoutineJson;
  };

  it('round-trips create, list, update and delete', async () => {
    const created = await create();
    expect(created).toMatchObject({
      agent_id: h.agentA,
      name: 'Morning digest',
      cron: '0 9 * * *',
      timezone: 'Europe/Berlin',
      enabled: true,
    });
    const listed = await h.call('GET', `/v1/agents/${h.agentA}/routines`, 'a');
    const body = (await listed.json()) as { routines: RoutineJson[]; nextAfter: string | null };
    expect(body.routines.map((r) => r.id)).toContain(created.id);
    expect(body.nextAfter).toBeNull();

    const patched = await h.call('PATCH', `/v1/routines/${created.id}`, 'a', {
      name: 'Evening digest',
      cron: '30 18 * * *',
      timezone: 'UTC',
    });
    expect(patched.status).toBe(HTTP_OK);
    const updated = (await patched.json()) as RoutineJson;
    expect(updated).toMatchObject({ name: 'Evening digest', cron: '30 18 * * *', timezone: 'UTC' });
    expect(updated.version).not.toBe(created.version);
    expect(localTime(updated.next_fire_at ?? '', 'UTC')).toEqual({ hour: 18, minute: 30 });

    const disabled = await h.call('PATCH', `/v1/routines/${created.id}`, 'a', { enabled: false });
    expect(((await disabled.json()) as RoutineJson).next_fire_at).toBeNull();

    expect((await h.call('DELETE', `/v1/routines/${created.id}`, 'a')).status).toBe(
      HTTP_NO_CONTENT,
    );
    expect((await h.call('DELETE', `/v1/routines/${created.id}`, 'a')).status).toBe(HTTP_NOT_FOUND);
  });

  it('computes next_fire_at in the routine timezone (DST aware)', async () => {
    const berlin = await create({ name: 'berlin' });
    const utc = await create({ name: 'utc', timezone: 'UTC' });
    expect(localTime(berlin.next_fire_at ?? '', 'Europe/Berlin')).toEqual({ hour: 9, minute: 0 });
    expect(localTime(utc.next_fire_at ?? '', 'UTC')).toEqual({ hour: 9, minute: 0 });
    // Winter UTC+1 / summer UTC+2: the UTC hour tracks the zone's current offset.
    const utcHour = localTime(berlin.next_fire_at ?? '', 'UTC').hour;
    expect([7, 8]).toContain(utcHour);
  });

  it('pages the list newest first with nextAfter', async () => {
    const first = await create({ name: 'p1' });
    const second = await create({ name: 'p2' });
    const page = await h.call('GET', `/v1/agents/${h.agentA}/routines?limit=1`, 'a');
    const one = (await page.json()) as { routines: RoutineJson[]; nextAfter: string | null };
    expect(one.routines.map((r) => r.id)).toEqual([second.id]);
    expect(one.nextAfter).toBe(second.id);
    const next = await h.call(
      'GET',
      `/v1/agents/${h.agentA}/routines?limit=1&after=${second.id}`,
      'a',
    );
    const two = (await next.json()) as { routines: RoutineJson[] };
    expect(two.routines.map((r) => r.id)).toEqual([first.id]);
  });

  it('refuses a stale expected_version with 409 version_conflict', async () => {
    const created = await create({ name: 'versioned' });
    const ok = await h.call('PATCH', `/v1/routines/${created.id}`, 'a', {
      name: 'v2',
      expected_version: created.version,
    });
    expect(ok.status).toBe(HTTP_OK);
    const stale = await h.call('PATCH', `/v1/routines/${created.id}`, 'a', {
      name: 'v3',
      expected_version: created.version,
    });
    expect(stale.status).toBe(HTTP_CONFLICT);
    const body = (await stale.json()) as { code: string; routine: RoutineJson };
    expect(body.code).toBe('version_conflict');
    expect(body.routine.name).toBe('v2');
  });

  it('answers 404 for a missing routine and for a missing agent', async () => {
    expect((await h.call('PATCH', `/v1/routines/${MISSING}`, 'a', { name: 'x' })).status).toBe(
      HTTP_NOT_FOUND,
    );
    expect((await h.call('GET', `/v1/agents/${MISSING}/routines`, 'a')).status).toBe(
      HTTP_NOT_FOUND,
    );
  });

  it("hides A's agent and routines from B on every route", async () => {
    const mine = await create({ name: 'private' });
    const list = await h.call('GET', `/v1/agents/${h.agentA}/routines`, 'b');
    expect(list.status).toBe(HTTP_NOT_FOUND);
    const post = await h.call('POST', `/v1/agents/${h.agentA}/routines`, 'b', scheduleBody());
    expect(post.status).toBe(HTTP_NOT_FOUND);
    const patch = await h.call('PATCH', `/v1/routines/${mine.id}`, 'b', { name: 'stolen' });
    expect(patch.status).toBe(HTTP_NOT_FOUND);
    expect((await h.call('DELETE', `/v1/routines/${mine.id}`, 'b')).status).toBe(HTTP_NOT_FOUND);
    const own = await h.call('GET', `/v1/agents/${h.agentB}/routines`, 'b');
    expect(((await own.json()) as { routines: unknown[] }).routines).toEqual([]);
    const after = await h.call('GET', `/v1/agents/${h.agentA}/routines`, 'a');
    const rows = ((await after.json()) as { routines: RoutineJson[] }).routines;
    expect(rows.find((r) => r.id === mine.id)?.name).toBe('private');
  });

  it('rejects the 21st routine of a user with 409 routine_limit', async () => {
    const path = `/v1/agents/${h.agentB}/routines`;
    for (let i = 0; i < MAX_ROUTINES; i += 1) {
      const res = await h.call('POST', path, 'b', scheduleBody({ name: `r${String(i)}` }));
      expect(res.status).toBe(HTTP_CREATED);
    }
    const over = await h.call('POST', path, 'b', scheduleBody());
    expect(over.status).toBe(HTTP_CONFLICT);
    expect(((await over.json()) as { code: string }).code).toBe('routine_limit');
  });
});

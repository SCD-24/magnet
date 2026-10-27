/**
 * Routines end to end on real Postgres (issue #188), part 3: the routine lifecycle. Edits,
 * disabling and deleting reach the scheduler on its next sync, a stale `expected_version` is a
 * 409, a deleted agent's routines are pinned, tenants cannot touch each other's routines, bad
 * input is a 400 (including prompts counted in bytes, not characters), and the history pages.
 *
 * Needs a migrated Postgres at DATABASE_URL; skipped without it. See `routines-e2e-harness.ts`.
 */
import { withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventBody, scheduleBody, startE2E } from './routines-e2e-harness.js';
import type { E2E, Fixtures, Person } from './routines-e2e-harness.js';
import { deleteAgent, execAs } from '../../../../services/task-scheduler/src/routines-seed.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const PROMPT_BYTES = 16_384;
const EMOJI = '\u{1F600}'; // 4 bytes of UTF-8, 2 UTF-16 code units
const NOON = '2026-06-01T12:00:00Z';

interface RoutineJson {
  id: string;
  version: number;
  enabled: boolean;
  prompt: string;
  cron: string | null;
  next_fire_at: string | null;
}

describe.skipIf(!DATABASE_URL)('routines end to end (lifecycle, isolation, input, paging)', () => {
  let h: E2E;
  let f: Fixtures;

  beforeAll(async () => {
    h = await startE2E(DATABASE_URL ?? '');
  }, TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  });
  beforeEach(() => {
    h.at(NOON);
  });
  afterEach(async () => {
    await h.cleanup();
  });

  const create = async (who: Person, agentId: string, body: Record<string, unknown>) => {
    const res = await h.call('POST', `/v1/agents/${agentId}/routines`, who, body);
    expect(res.status).toBe(201);
    return (await res.json()) as RoutineJson;
  };
  const patch = (who: Person, id: string, body: Record<string, unknown>) =>
    h.call('PATCH', `/v1/routines/${id}`, who, body);
  const code = async (res: Response) => ((await res.json()) as { code: string }).code;
  const page = async <T>(who: Person, path: string, key: string) => {
    const res = await h.call('GET', path, who);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    return { items: body[key] as T[], nextAfter: body['nextAfter'] as string | null };
  };

  it(
    'propagates an edit, a disable, a re-enable and a delete to the trigger on the next sync',
    async () => {
      f = await h.fixtures();
      const made = await create(f.u, f.u.x, scheduleBody({ cron: '0 13 * * *', prompt: 'v1' }));
      await h.sync();
      expect((await h.triggers(made.id))[0]).toMatchObject({ goal: 'v1' });

      const edited = await patch(f.u, made.id, { cron: '30 14 * * *', prompt: 'v2' });
      expect(edited.status).toBe(200);
      expect(((await edited.json()) as RoutineJson).version).toBeGreaterThan(made.version);
      await h.sync();
      const [row, ...rest] = await h.triggers(made.id);
      expect(rest).toHaveLength(0);
      expect(row).toMatchObject({ goal: 'v2', spec: { schedule: 'CRON_TZ=UTC 30 14 * * *' } });
      expect(row?.next_fire_at?.toISOString()).toBe('2026-06-01T14:30:00.000Z');

      const off = await patch(f.u, made.id, { enabled: false });
      expect(((await off.json()) as RoutineJson).next_fire_at).toBeNull();
      const synced = await h.sync();
      expect(synced.routinesDeleted).toBeGreaterThanOrEqual(1);
      expect(await h.triggers(made.id)).toHaveLength(0);
      h.at('2026-06-01T15:00:00Z');
      await h.tick();
      expect(await h.tasks(f.u.id)).toHaveLength(0);

      await patch(f.u, made.id, { enabled: true });
      await h.sync();
      expect(await h.triggers(made.id)).toHaveLength(1);

      const del = await h.call('DELETE', `/v1/routines/${made.id}`, f.u);
      expect(del.status).toBe(204);
      expect((await h.call('DELETE', `/v1/routines/${made.id}`, f.u)).status).toBe(404);
      await h.sync();
      expect(await h.triggers(made.id)).toHaveLength(0);
      h.at('2026-06-02T15:00:00Z');
      await h.tick();
      expect(await h.tasks(f.u.id)).toHaveLength(0);
    },
    TIMEOUT_MS,
  );

  it(
    'rejects a stale expected_version with 409 and the current routine, accepts the current one',
    async () => {
      f = await h.fixtures();
      const made = await create(f.u, f.u.x, scheduleBody());
      const first = await patch(f.u, made.id, { name: 'renamed', expected_version: made.version });
      expect(first.status).toBe(200);
      const current = (await first.json()) as RoutineJson;
      expect(current.version).not.toBe(made.version);

      const stale = await patch(f.u, made.id, { name: 'lost', expected_version: made.version });
      expect(stale.status).toBe(409);
      const body = (await stale.json()) as {
        code: string;
        routine: RoutineJson & { name: string };
      };
      expect(body.code).toBe('version_conflict');
      expect(body.routine).toMatchObject({
        id: made.id,
        version: current.version,
        name: 'renamed',
      });

      const ok = await patch(f.u, made.id, { name: 'again', expected_version: current.version });
      expect(ok.status).toBe(200);
      // Without expected_version the last write wins.
      expect((await patch(f.u, made.id, { name: 'blind' })).status).toBe(200);
      expect((await patch(f.u, made.id, {})).status).toBe(400);
    },
    TIMEOUT_MS,
  );

  it(
    'pins a routine whose agent was deleted: the API hides and refuses it, the scheduler still fires it',
    async () => {
      f = await h.fixtures();
      const made = await create(f.u, f.u.y, scheduleBody({ cron: '0 13 * * *' }));
      const keep = await create(f.u, f.u.x, scheduleBody({ cron: '0 13 * * *' }));
      await h.sync();
      await deleteAgent(h.seed, f.u.id, f.u.y);

      // The tenant policy needs the agent to exist, so the orphan can neither be edited nor
      // listed under its agent; it can still be deleted, which is the way to clean it up.
      expect((await h.call('GET', `/v1/agents/${f.u.y}/routines`, f.u)).status).toBe(404);
      expect(
        (await h.call('POST', `/v1/agents/${f.u.y}/routines`, f.u, scheduleBody())).status,
      ).toBe(404);
      expect((await patch(f.u, made.id, { name: 'ghost' })).status).not.toBe(200);

      h.at('2026-06-01T13:00:05Z');
      await h.tick();
      // Nothing ties a routine to its agent in the scheduler: it keeps firing (there is no FK and
      // no agent check), so the orphan and the healthy routine both start a run.
      const tasks = await h.tasks(f.u.id);
      expect(tasks.map((t) => t.routine_id).sort()).toEqual([made.id, keep.id].sort());
      expect(h.startsOf(f.u.id)).toHaveLength(2);

      expect((await h.call('DELETE', `/v1/routines/${made.id}`, f.u)).status).toBe(204);
      await h.sync();
      expect(await h.triggers(made.id)).toHaveLength(0);
    },
    TIMEOUT_MS,
  );

  it(
    'answers 404 for every cross-tenant access and blocks writing to another tenant at the database',
    async () => {
      f = await h.fixtures();
      const mine = await create(f.u, f.u.x, scheduleBody());
      const theirs = await create(f.v, f.v.w, eventBody());

      const attempts = [
        h.call('GET', `/v1/agents/${f.u.x}/routines`, f.v),
        h.call('POST', `/v1/agents/${f.u.x}/routines`, f.v, scheduleBody()),
        h.call('PATCH', `/v1/routines/${mine.id}`, f.v, { name: 'stolen' }),
        h.call('DELETE', `/v1/routines/${mine.id}`, f.v),
        h.call('GET', `/v1/routines/${mine.id}/runs`, f.v),
      ];
      for (const res of await Promise.all(attempts)) {
        expect(res.status).toBe(404);
        expect(await code(res)).toBe('not_found');
      }
      // A routine body naming someone else's agent in the body is refused before the database.
      const mismatch = await h.call('POST', `/v1/agents/${f.v.w}/routines`, f.v, {
        ...scheduleBody(),
        agent_id: f.u.x,
      });
      expect(mismatch.status).toBe(400);

      // Untouched, and each side still sees only its own.
      const own = await page<RoutineJson>(f.u, `/v1/agents/${f.u.x}/routines`, 'routines');
      expect(own.items.map((r) => r.id)).toEqual([mine.id]);
      expect((await h.call('GET', `/v1/routines/${theirs.id}/runs`, f.v)).status).toBe(200);
      expect((await h.call('GET', `/v1/agents/${f.u.x}/routines`, null)).status).toBe(401);

      // Row-level security: V cannot attach a routine to U's agent even with direct SQL.
      const insert = `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, timezone, prompt)
        VALUES ('${ulid()}', $1, $2, 'x', 'schedule', '0 * * * *', 'UTC', 'p')`;
      await expect(
        withUserContext(h.routines, f.v.id, (c) => c.query(insert, [f.v.id, f.u.x])),
      ).rejects.toThrow(/row-level security/);
      await expect(
        withUserContext(h.routines, f.v.id, (c) => c.query(insert, [f.u.id, f.v.w])),
      ).rejects.toThrow(/row-level security/);
      // The read-only API role cannot write at all.
      await expect(
        withUserContext(h.reader, f.u.id, (c) => c.query(insert, [f.u.id, f.u.x])),
      ).rejects.toThrow(/permission denied/);
      // And the scheduler's own role only reads routines.
      await expect(
        withUserContext(h.scheduler, f.u.id, (c) =>
          c.query('UPDATE scheduling.routine SET name = $1 WHERE id = $2', ['x', mine.id]),
        ),
      ).rejects.toThrow(/permission denied/);
    },
    TIMEOUT_MS,
  );

  it(
    'counts the prompt in UTF-8 bytes: 4096 emoji fit, one more is a 400 on create and on edit',
    async () => {
      f = await h.fixtures();
      const fits = EMOJI.repeat(PROMPT_BYTES / 4);
      const made = await create(f.u, f.u.x, scheduleBody({ prompt: fits }));
      expect(Buffer.byteLength(made.prompt)).toBe(PROMPT_BYTES);

      const over = `${fits}a`;
      expect(over.length).toBeLessThanOrEqual(PROMPT_BYTES);
      const res = await h.call(
        'POST',
        `/v1/agents/${f.u.x}/routines`,
        f.u,
        scheduleBody({ prompt: over }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { fields: Record<string, string[]> }).fields).toHaveProperty(
        'prompt',
      );

      const accented = 'é'.repeat(PROMPT_BYTES / 2 + 1);
      const two = await h.call(
        'POST',
        `/v1/agents/${f.u.x}/routines`,
        f.u,
        scheduleBody({ prompt: accented }),
      );
      expect(two.status).toBe(400);

      const edit = await patch(f.u, made.id, { prompt: over });
      expect(edit.status).toBe(400);
      // Characters beyond the contract's limit are refused too.
      const long = await h.call(
        'POST',
        `/v1/agents/${f.u.x}/routines`,
        f.u,
        scheduleBody({ prompt: 'a'.repeat(PROMPT_BYTES + 1) }),
      );
      expect(long.status).toBe(400);
      expect(
        (
          await execAs(h.reader, f.u.id, 'SELECT 1 FROM scheduling.routine WHERE user_id = $1', [
            f.u.id,
          ])
        ).rowCount,
      ).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'rejects unusable cron, timezone and shape with 400, and skips an unusable stored cron without blocking others',
    async () => {
      f = await h.fixtures();
      const bad: Record<string, unknown>[] = [
        scheduleBody({ cron: 'not a cron' }),
        scheduleBody({ cron: '99 * * * *' }),
        scheduleBody({ cron: '   ' }),
        scheduleBody({ timezone: 'Mars/Olympus' }),
        scheduleBody({ name: '' }),
        scheduleBody({ kind: 'weekly' }),
        { ...scheduleBody(), cron: undefined },
        eventBody({ event_filter: undefined }),
      ];
      for (const body of bad) {
        const res = await h.call('POST', `/v1/agents/${f.u.x}/routines`, f.u, body);
        expect(res.status).toBe(400);
        expect(await code(res)).toBe('invalid_argument');
      }
      const made = await create(f.u, f.u.x, scheduleBody());
      expect((await patch(f.u, made.id, { cron: 'nope' })).status).toBe(400);
      expect((await patch(f.u, made.id, { timezone: 'Nowhere/Land' })).status).toBe(400);
      expect((await patch(f.u, made.id, { cron: null })).status).toBe(400);
      expect((await h.call('PATCH', `/v1/routines/not-an-id`, f.u, { name: 'x' })).status).toBe(
        400,
      );
      expect((await h.call('GET', `/v1/agents/not-an-id/routines`, f.u)).status).toBe(400);

      // A row that got past the API (e.g. written by hand) with a cron the scheduler cannot
      // parse is skipped on sync; healthy routines still sync.
      const broken = await h.seedRoutine(f.u.id, f.u.y, { cron: 'definitely not cron' });
      await h.sync();
      expect(await h.triggers(broken)).toHaveLength(0);
      expect(await h.triggers(made.id)).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'pages the run history across 120 runs and 10 skips without gaps or repeats, newest first',
    async () => {
      f = await h.fixtures();
      const made = await create(f.u, f.u.x, scheduleBody());
      const other = await create(f.u, f.u.x, scheduleBody({ name: 'other' }));
      const at = new Date(NOON);
      await h.seedRuns(
        f.u.id,
        made.id,
        at,
        Array.from({ length: 120 }, (_, i) => (i + 1) * 1000),
      );
      await h.seedRuns(f.u.id, other.id, at, [500, 1500]);
      for (let i = 0; i < 10; i += 1) {
        await h.event(f.u.id, 'routine.run.skipped', { routineId: made.id, reason: 'overlap' });
      }
      const path = `/v1/routines/${made.id}/runs`;
      const keys: string[] = [];
      let after: string | null = null;
      let pages = 0;
      do {
        const q: string = `?limit=50${after === null ? '' : `&after=${after}`}`;
        const got: {
          items: { task_id: string | null; skipped: boolean }[];
          nextAfter: string | null;
        } = await page(f.u, `${path}${q}`, 'runs');
        pages += 1;
        got.items.forEach((r, i) => keys.push(r.task_id ?? `skip-${String(pages)}-${String(i)}`));
        expect(got.items.length).toBeLessThanOrEqual(50);
        after = got.nextAfter;
      } while (after !== null && pages < 10);
      expect(keys).toHaveLength(130);
      expect(new Set(keys).size).toBe(130);
      expect(pages).toBe(3);

      // The default page size is 50; a huge limit is clamped to 200 and returns everything.
      expect((await page(f.u, path, 'runs')).items).toHaveLength(50);
      const all = await page<{ skipped: boolean }>(f.u, `${path}?limit=9999`, 'runs');
      expect(all.items).toHaveLength(130);
      expect(all.nextAfter).toBeNull();
      expect(all.items.filter((r) => r.skipped)).toHaveLength(10);
      // The other routine's runs never leak in.
      expect((await page(f.u, `/v1/routines/${other.id}/runs`, 'runs')).items).toHaveLength(2);

      for (const query of ['?limit=0', '?limit=abc', '?after=nope']) {
        expect((await h.call('GET', `${path}${query}`, f.u)).status).toBe(400);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'pages an agent routine list with a cursor',
    async () => {
      f = await h.fixtures();
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1)
        ids.push((await create(f.u, f.u.x, scheduleBody({ name: `n${String(i)}` }))).id);
      const seen: string[] = [];
      let after: string | null = null;
      do {
        const q: string = `?limit=2${after === null ? '' : `&after=${after}`}`;
        const got: { items: RoutineJson[]; nextAfter: string | null } = await page(
          f.u,
          `/v1/agents/${f.u.x}/routines${q}`,
          'routines',
        );
        seen.push(...got.items.map((r) => r.id));
        after = got.nextAfter;
      } while (after !== null);
      expect(seen).toEqual([...ids].sort().reverse());
    },
    TIMEOUT_MS,
  );
});

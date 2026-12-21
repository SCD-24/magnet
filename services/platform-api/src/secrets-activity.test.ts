import { SecretActivityPage } from '@magnet/api-contract/secrets';
import { describe, expect, it } from 'vitest';
import {
  HTTP_BAD_REQUEST,
  HTTP_NOT_FOUND,
  HTTP_OK,
  OTHER,
  USER,
  activityCalls,
  call,
  db,
  seed,
  useSecretsHarness,
} from './secrets-harness.js';

useSecretsHarness();

const ROUTINE = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const GONE = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const HASH = '3fa9c1d2' + 'a'.repeat(56);
const get = (id: string, query = '') =>
  call('GET', `/v1/secrets/${id}/unattended-activity${query}`);
const used = (id: string, routine: string | null, hash: string | null = '3fa9c1d2') => ({
  id,
  kind: 'used',
  occurred_at: new Date('2026-12-20T01:00:00Z'),
  host: 'api.github.com',
  routine_id: routine,
  command_hash: hash,
  turned_on: null,
  changed_by: null,
});
const changed = (id: string, on: boolean, by: string) => ({
  id,
  kind: 'changed',
  occurred_at: new Date('2026-12-18T13:12:00Z'),
  host: 'api.github.com',
  routine_id: null,
  command_hash: null,
  turned_on: on,
  changed_by: by,
});

describe('GET /v1/secrets/:id/unattended-activity (#230)', () => {
  it('returns used and changed rows with the routine name, the short hash and byYou', async () => {
    const mine = seed(USER, { name: 'gh', host: 'api.github.com', status: 'set' });
    db.routines = { [ROUTINE]: 'Nightly push' };
    db.activity = [
      used('01ARZ3NDEKTSV4RRFFQ69G5F03', ROUTINE),
      used('01ARZ3NDEKTSV4RRFFQ69G5F02', GONE),
      used('01ARZ3NDEKTSV4RRFFQ69G5F01', null, null),
      changed('01ARZ3NDEKTSV4RRFFQ69G5F00', true, USER),
      changed('01ARZ3NDEKTSV4RRFFQ69G5EZZ', false, OTHER),
    ];
    const res = await get(mine.id);
    expect(res.status).toBe(HTTP_OK);
    const page = SecretActivityPage.parse(await res.json());
    expect(page.next).toBeNull();
    expect(page.rows).toMatchObject([
      { kind: 'used', routineName: 'Nightly push', routineGone: false, commandHash: '3fa9c1d2' },
      { kind: 'used', routineName: null, routineGone: true },
      { kind: 'used', routineName: null, routineGone: false, commandHash: null },
      { kind: 'changed', to: true, byYou: true },
      { kind: 'changed', to: false, byYou: false },
    ]);
  });

  it('asks the database for this secret by id, name, host and creation time, one row past the limit', async () => {
    const mine = seed(USER, { name: 'gh', host: 'api.github.com', status: 'set' });
    await get(mine.id, '?limit=5&before=01ARZ3NDEKTSV4RRFFQ69G5F03');
    expect(activityCalls).toEqual([
      [mine.id, 'gh', 'api.github.com', mine.created_at, '01ARZ3NDEKTSV4RRFFQ69G5F03', 6],
    ]);
  });

  it('pages: a full page carries next, the last page does not', async () => {
    const mine = seed(USER, { status: 'set' });
    db.activity = ['C', 'B', 'A'].map((x) => changed(`01ARZ3NDEKTSV4RRFFQ69G5F0${x}`, true, USER));
    const first = SecretActivityPage.parse(await (await get(mine.id, '?limit=2')).json());
    expect(first.rows).toHaveLength(2);
    expect(first.next).toBe('01ARZ3NDEKTSV4RRFFQ69G5F0B');
    const last = SecretActivityPage.parse(await (await get(mine.id, '?limit=5')).json());
    expect(last.rows).toHaveLength(3);
    expect(last.next).toBeNull();
  });

  it('cuts a routine name at 60 characters and marks the cut with an ellipsis', async () => {
    const mine = seed(USER, { status: 'set' });
    db.routines = { [ROUTINE]: 'x'.repeat(100) };
    db.activity = [used('01ARZ3NDEKTSV4RRFFQ69G5F03', ROUTINE)];
    const page = SecretActivityPage.parse(await (await get(mine.id)).json());
    expect(page.rows[0]).toMatchObject({ routineName: `${'x'.repeat(60)}\u2026` });
  });

  it('keeps a routine name of exactly 60 characters whole', async () => {
    const mine = seed(USER, { status: 'set' });
    db.routines = { [ROUTINE]: 'x'.repeat(60) };
    db.activity = [used('01ARZ3NDEKTSV4RRFFQ69G5F03', ROUTINE)];
    const page = SecretActivityPage.parse(await (await get(mine.id)).json());
    expect(page.rows[0]).toMatchObject({ routineName: 'x'.repeat(60) });
  });

  it("answers 404 for another user's secret, an unknown id and a bad id, and asks no activity", async () => {
    const theirs = seed(OTHER, { status: 'set' });
    db.activity = [changed('01ARZ3NDEKTSV4RRFFQ69G5F00', true, OTHER)];
    for (const id of [theirs.id, '00000000-0000-4000-8000-000000000000', 'nope']) {
      const res = await get(id);
      expect(res.status).toBe(HTTP_NOT_FOUND);
    }
    expect(activityCalls).toEqual([]);
  });

  it('refuses a bad limit or before', async () => {
    const mine = seed(USER, { status: 'set' });
    for (const q of ['?limit=0', '?limit=51', '?limit=x', '?before=abc', '?limit=-1']) {
      expect((await get(mine.id, q)).status).toBe(HTTP_BAD_REQUEST);
    }
  });

  it('never returns the request id, the tool ref, the task, the full hash or a secret value', async () => {
    const mine = seed(USER, { status: 'set' });
    db.activity = [
      {
        ...used('01ARZ3NDEKTSV4RRFFQ69G5F03', ROUTINE),
        request_id: 'req-1',
        tool_ref: 'exec',
        task_id: 'task-1',
      },
    ];
    const text = await (await get(mine.id)).text();
    for (const leak of ['req-1', 'exec', 'task-1', HASH, 'request_id', 'tool_ref']) {
      expect(text).not.toContain(leak);
    }
  });

  it('is GET only and needs a login', async () => {
    const mine = seed(USER, { status: 'set' });
    expect((await call('POST', `/v1/secrets/${mine.id}/unattended-activity`, {})).status).not.toBe(
      HTTP_OK,
    );
    expect(
      (await call('GET', `/v1/secrets/${mine.id}/unattended-activity`, undefined, 'bad')).status,
    ).toBe(401);
  });
});

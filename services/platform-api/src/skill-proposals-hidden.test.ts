/**
 * The proposal review routes over hidden skill keys (development-workflow and engineering pattern
 * keys): while NATIVE_DEVELOPMENT is off a hidden key, or a proposal for one, is answered exactly
 * as an unknown one and nothing is written; while it is on they behave like any other.
 */
import { SKILL_INSTRUCTIONS_MAX } from '@magnet/api-contract/skills';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT,
  accept,
  call,
  custom,
  db,
  file,
  list,
  pendingCount,
  reject,
  resetStore,
  seenSql,
  setNativeDevelopment,
  skill,
  startSkillServer,
  stopSkillServer,
} from './skill-proposals-harness.js';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
/** One development-workflow key and one engineering pattern key. */
const HIDDEN = ['dev-plan', 'fakes'] as const;
/** Instructions long enough to exceed the accept body's byte limit. */
const OVERSIZE = 'x'.repeat(SKILL_INSTRUCTIONS_MAX * 10);

const answer = async (res: Promise<Response>) => {
  const got = await res;
  return { status: got.status, body: await got.text() };
};
const get = (id: string) => call('GET', `/v1/me/skill-proposals/${id}`);
const widen = (key: string) => call('POST', `/v1/me/skills/${key}/widen`);
const writes = () => seenSql.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)\b/.test(sql));

beforeAll(startSkillServer);
afterAll(stopSkillServer);
beforeEach(resetStore);

describe('hidden skill keys with NATIVE_DEVELOPMENT off', () => {
  beforeEach(() => setNativeDevelopment(false));

  it('leaves their proposals out of both lists and out of the pending count', async () => {
    const shown = file();
    for (const key of HIDDEN) file({ key });
    file({ key: 'dev-map', status: 'rejected' });
    expect((await list()).map((p) => p.id)).toEqual([shown.id]);
    expect((await list('?status=all')).map((p) => p.id)).toEqual([shown.id]);
    expect(await pendingCount()).toBe(1);
  });

  it.each(HIDDEN)('answers get, accept and reject of a %s proposal as unknown', async (key) => {
    for (const status of ['pending', 'rejected']) {
      const p = file({ key, status });
      for (const route of [get, accept, reject]) {
        const unknown = await answer(route(ulid()));
        expect(unknown.status).toBe(HTTP_NOT_FOUND);
        expect(await answer(route(p.id))).toEqual(unknown);
      }
      expect(p.status).toBe(status);
    }
    expect(writes()).toEqual([]);
  });

  it.each([
    [HTTP_BAD_REQUEST, { key: 'other' }],
    [HTTP_TOO_LARGE, { instructions: OVERSIZE }],
  ])('answers a %i accept body before looking the proposal up', async (status, edits) => {
    const p = file({ key: 'dev-plan' });
    const unknown = await answer(accept(ulid(), edits));
    expect(unknown.status).toBe(status);
    expect(await answer(accept(p.id, edits))).toEqual(unknown);
    expect(writes()).toEqual([]);
  });

  it.each(HIDDEN)('answers widening %s as an unknown key, writing nothing', async (key) => {
    custom(key, 'Steps.', AGENT);
    const unknown = await answer(widen('ghost'));
    expect(unknown.status).toBe(HTTP_NOT_FOUND);
    seenSql.length = 0;
    expect(await answer(widen(key))).toEqual(unknown);
    expect(writes()).toEqual([]);
    expect(skill(key)?.scope).toBe(AGENT);
    expect(db.versions).toEqual([]);
  });
});

describe('the same keys with NATIVE_DEVELOPMENT on', () => {
  beforeEach(() => setNativeDevelopment(true));

  it('lists, counts and gets their proposals', async () => {
    const [first, second] = HIDDEN.map((key) => file({ key }));
    expect((await list()).map((p) => p.id)).toEqual([second?.id, first?.id]);
    expect((await list('?status=all')).map((p) => p.id)).toEqual([second?.id, first?.id]);
    expect(await pendingCount()).toBe(HIDDEN.length);
    expect((await get(first?.id ?? '')).status).toBe(HTTP_OK);
  });

  it.each(HIDDEN)('decides %s proposals and widens the key', async (key) => {
    // A new skill under a built-in key is refused as taken, not as unknown.
    expect((await accept(file({ key }).id)).status).toBe(HTTP_CONFLICT);
    const p = file({ key });
    expect((await reject(p.id)).status).toBe(HTTP_OK);
    expect(p.status).toBe('rejected');
    custom(key, 'Steps.', AGENT);
    expect((await widen(key)).status).toBe(HTTP_NO_CONTENT);
    expect(skill(key)?.scope).toBeNull();
  });
});

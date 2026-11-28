import { createHash } from 'node:crypto';
import { ReviewSummary, SkillProposal } from '@magnet/api-contract';
import { SKILL_INSTRUCTIONS_MAX, builtinSkill } from '@magnet/api-contract/skills';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT,
  OTHER,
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
  skill,
  startSkillServer,
  stopSkillServer,
} from './skill-proposals-harness.js';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

beforeAll(startSkillServer);
afterAll(stopSkillServer);
beforeEach(resetStore);

describe('skill proposal review routes', () => {
  it('counts pending proposals in SQL for zero, one and several, as a number', async () => {
    expect(await pendingCount()).toBe(0);
    file();
    expect(await pendingCount()).toBe(1);
    file({ key: 'b' });
    file({ key: 'c', status: 'rejected' });
    file({ key: 'd', userId: OTHER });
    seenSql.length = 0;
    const body = (await (await call('GET', '/v1/me/review/summary')).json()) as ReviewSummary;
    expect(body).toEqual({ pending_count: 2 });
    expect(seenSql.some((s) => s.includes('count(*)'))).toBe(true);
    expect(seenSql.some((s) => s.includes('ORDER BY created_at'))).toBe(false);
  });

  it('lists pending proposals newest first, all with ?status=all, and gets one with its current text', async () => {
    custom('sort-mail', 'Old steps.');
    const older = file();
    const newer = file({ key: 'sort-mail', kind: 'update', baseHash: sha('Old steps.') });
    const decided = file({ key: 'other', status: 'rejected' });
    expect((await list()).map((p) => p.id)).toEqual([newer.id, older.id]);
    expect((await list('?status=all')).map((p) => p.id)).toEqual([decided.id, newer.id, older.id]);
    expect((await call('GET', '/v1/me/skill-proposals?status=bogus')).status).toBe(
      HTTP_BAD_REQUEST,
    );

    const one = SkillProposal.parse(
      await (await call('GET', `/v1/me/skill-proposals/${newer.id}`)).json(),
    );
    expect(one).toMatchObject({ agent_name: 'Alice', kind: 'update', status: 'pending' });
    expect(one.current).toEqual({
      name: 'sort-mail',
      description: 'd',
      instructions: 'Old steps.',
    });
    expect((await list())[1]?.current).toBeNull();
  });

  it('accepts a new skill scoped to the proposing agent, with an agent_proposal version', async () => {
    const p = file();
    const res = await accept(p.id);
    expect(res.status).toBe(HTTP_OK);
    expect(SkillProposal.parse(await res.json()).status).toBe('accepted');
    expect(skill('triage-inbox')).toMatchObject({ scope: AGENT, instructions: p.instructions });
    expect(db.versions).toEqual([
      expect.objectContaining({ key: 'triage-inbox', origin: 'agent_proposal', proposalId: p.id }),
    ]);
    expect(await pendingCount()).toBe(0);
  });

  it('accepts an update with the user edits, leaving its scope as it is', async () => {
    custom('sort-mail', 'Old steps.', AGENT);
    const p = file({ key: 'sort-mail', kind: 'update', baseHash: sha('Old steps.') });
    expect((await accept(p.id, { instructions: 'Edited steps.' })).status).toBe(HTTP_OK);
    expect(skill('sort-mail')).toMatchObject({ instructions: 'Edited steps.', scope: AGENT });
    expect(db.versions[0]).toMatchObject({ origin: 'agent_proposal', proposalId: p.id });
  });

  it('accepts an update of a built-in as an override of its default text', async () => {
    const def = builtinSkill('web-research');
    const p = file({ key: 'web-research', kind: 'update', baseHash: sha(def?.instructions ?? '') });
    expect((await accept(p.id)).status).toBe(HTTP_OK);
    expect(skill('web-research')).toMatchObject({ builtin: true, instructions: p.instructions });
  });

  it.each([
    ['base_changed', () => custom('sort-mail', 'Changed since.'), sha('Old steps.')],
    ['skill_gone', () => undefined, sha('Old steps.')],
  ])('answers 409 %s for an update whose base moved', async (code, setup, baseHash) => {
    setup();
    const p = file({ key: 'sort-mail', kind: 'update', baseHash });
    const res = await accept(p.id);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code });
    expect(db.versions).toEqual([]);
    expect(await pendingCount()).toBe(1);
  });

  it('answers 409 key_taken for a new skill whose key now exists', async () => {
    custom('triage-inbox', 'Mine.');
    const res = await accept(file().id);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'key_taken' });
    expect(skill('triage-inbox')?.instructions).toBe('Mine.');
  });

  it('answers 409 key_taken for a new skill whose key is reserved, writing nothing', async () => {
    const p = file({ key: 'web-research' });
    const res = await accept(p.id);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'key_taken' });
    expect(seenSql.some((s) => s.startsWith('INSERT'))).toBe(false);
    expect(db.skills).toEqual([]);
    expect(db.versions).toEqual([]);
    expect(await pendingCount()).toBe(1);
  });

  it('answers 409 already_decided to a second accept and to a reject after it', async () => {
    const p = file();
    expect((await accept(p.id)).status).toBe(HTTP_OK);
    const again = await accept(p.id);
    expect(again.status).toBe(HTTP_CONFLICT);
    expect(await again.json()).toMatchObject({ code: 'already_decided' });
    expect((await reject(p.id)).status).toBe(HTTP_CONFLICT);
    expect(db.versions).toHaveLength(1);
  });

  it('rejects a pending proposal, freeing its slot of the per-agent cap', async () => {
    const p = file();
    file({ key: 'b' });
    expect(await pendingCount()).toBe(2);
    const res = await reject(p.id);
    expect(res.status).toBe(HTTP_OK);
    expect(SkillProposal.parse(await res.json()).status).toBe('rejected');
    expect(await pendingCount()).toBe(1);
    expect(db.skills).toEqual([]);
  });

  it('widens a scoped skill to every agent; 404 for an unknown key', async () => {
    custom('sort-mail', 'Steps.', AGENT);
    expect((await call('POST', '/v1/me/skills/sort-mail/widen')).status).toBe(HTTP_NO_CONTENT);
    expect(skill('sort-mail')?.scope).toBeNull();
    expect((await call('POST', '/v1/me/skills/ghost/widen')).status).toBe(HTTP_NOT_FOUND);
  });

  it("answers 404 for another user's proposal and for a malformed id", async () => {
    const p = file({ userId: OTHER });
    expect((await call('GET', `/v1/me/skill-proposals/${p.id}`)).status).toBe(HTTP_NOT_FOUND);
    expect((await accept(p.id)).status).toBe(HTTP_NOT_FOUND);
    expect((await reject(p.id)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('GET', '/v1/me/skill-proposals/nope')).status).toBe(HTTP_NOT_FOUND);
    expect(await list()).toEqual([]);
    expect(p.status).toBe('pending');
  });

  it('answers 400 for edited text over the cap, or an unknown field, and changes nothing', async () => {
    const p = file();
    const tooLong = { instructions: 'x'.repeat(SKILL_INSTRUCTIONS_MAX + 1) };
    expect((await accept(p.id, tooLong)).status).toBe(HTTP_BAD_REQUEST);
    expect((await accept(p.id, { key: 'other' })).status).toBe(HTTP_BAD_REQUEST);
    expect(db.skills).toEqual([]);
    expect(await pendingCount()).toBe(1);
  });
});

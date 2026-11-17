/**
 * Accepting and rejecting agent skill proposals over real Postgres RLS, as platform_api_skills
 * (filings as agent_worker_skills through runtime.file_skill_proposal): an accepted new skill is
 * scoped to its agent and versioned as `agent_proposal`, a stale update is refused with nothing
 * written, a reject frees a slot of the per-agent cap, widening reaches every agent, and another
 * user's proposal is unknown.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { createHash } from 'node:crypto';
import {
  createPool,
  decideProposal,
  fileProposal,
  getProposal,
  listVersions,
  migrate,
  skillsForAgent,
  userSkills,
  withUserContext,
} from '@magnet/db';
import type { FileProposalArgs } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcceptRefused, acceptProposal } from './skill-proposals.js';
import { createCustom, widenSkill } from './skills-store.js';

const databaseUrl = process.env.DATABASE_URL;
const PENDING_CAP = 3;
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

/** A pool whose connections act as `role`. */
function poolAs(role: string): pg.Pool {
  const pool = createPool(databaseUrl ?? '');
  pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

describe.skipIf(databaseUrl === undefined)('skill proposals (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const agent = ulid();
  const otherAgent = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  let worker: pg.Pool;
  const as = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(api, user, fn);
  const draft = (over: Partial<FileProposalArgs>): FileProposalArgs => ({
    agentId: agent,
    taskId: ulid(),
    key: 'triage-inbox',
    kind: 'new',
    name: 'Triage inbox',
    description: 'Sort new mail.',
    instructions: 'Label each message.',
    baseHash: null,
    fromOutsideContent: false,
    ...over,
  });
  const file = (over: Partial<FileProposalArgs> = {}) =>
    withUserContext(worker, userA, (c) => fileProposal(c, draft(over)));
  const filedId = async (over: Partial<FileProposalArgs> = {}) => {
    const res = await file(over);
    if (!res.ok) throw new Error(`filing refused: ${res.reason}`);
    return res.id;
  };
  const refusalOf = (p: Promise<unknown>) =>
    p.then(
      () => 'accepted',
      (err: unknown) => (err instanceof AcceptRefused ? err.reason : err),
    );

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    api = poolAs('platform_api_skills');
    worker = poolAs('agent_worker_skills');
  });
  afterAll(async () => {
    if (admin !== undefined) {
      for (const table of ['user_skills', 'skill_version', 'skill_proposal']) {
        await admin.query(`DELETE FROM runtime.${table} WHERE user_id = ANY($1)`, [[userA, userB]]);
      }
    }
    await Promise.all([admin?.end(), api?.end(), worker?.end()]);
  });

  it('accepts a new skill scoped to the proposing agent, versioned as agent_proposal', async () => {
    const id = await filedId();
    const accepted = await as(userA, (c) => acceptProposal(c, userA, id, {}));
    expect(accepted).toMatchObject({ id, status: 'accepted' });
    expect(accepted.decidedAt).toBeInstanceOf(Date);
    const own = await as(userA, (c) => skillsForAgent(c, userA, agent, new Set()));
    const other = await as(userA, (c) => skillsForAgent(c, userA, otherAgent, new Set()));
    expect(own.map((s) => s.key)).toContain('triage-inbox');
    expect(other.map((s) => s.key)).not.toContain('triage-inbox');
    const [v1] = await as(userA, (c) => listVersions(c, 'triage-inbox'));
    expect(v1).toMatchObject({ version: 1, origin: 'agent_proposal', proposalId: id });
    expect(await refusalOf(as(userA, (c) => acceptProposal(c, userA, id, {})))).toBe(
      'already_decided',
    );
  });

  it('accepts an update with the user edits; a stale base is refused with nothing written', async () => {
    await as(userA, (c) =>
      createCustom(c, userA, { name: 'Sort mail', description: 'd', instructions: 'Old.' }),
    );
    const stale = await filedId({ key: 'sort-mail', kind: 'update', baseHash: sha('Older.') });
    expect(await refusalOf(as(userA, (c) => acceptProposal(c, userA, stale, {})))).toBe(
      'base_changed',
    );
    expect((await as(userA, (c) => getProposal(c, stale)))?.status).toBe('pending');
    expect(await as(userA, (c) => listVersions(c, 'sort-mail'))).toHaveLength(1);

    const fresh = await filedId({ key: 'sort-mail', kind: 'update', baseHash: sha('Old.') });
    await as(userA, (c) => acceptProposal(c, userA, fresh, { instructions: 'Edited.' }));
    const now = (await as(userA, (c) => userSkills(c, userA))).find((s) => s.key === 'sort-mail');
    expect(now?.instructions).toBe('Edited.');
    const [head] = await as(userA, (c) => listVersions(c, 'sort-mail'));
    expect(head).toMatchObject({
      origin: 'agent_proposal',
      proposalId: fresh,
      instructions: 'Edited.',
    });
    await as(userA, (c) => decideProposal(c, stale, 'rejected'));
  });

  it('a reject frees a slot of the per-agent pending cap', async () => {
    const ids: string[] = [];
    for (let i = 0; i < PENDING_CAP; i += 1) ids.push(await filedId({ key: `cap-${i}` }));
    expect(await file({ key: 'cap-x' })).toEqual({ ok: false, reason: 'proposal_cap' });
    expect(await as(userA, (c) => decideProposal(c, ids[0] ?? '', 'rejected'))).toMatchObject({
      status: 'rejected',
    });
    expect(await file({ key: 'cap-x' })).toMatchObject({ ok: true });
  });

  it('widens a scoped skill to every agent; an unknown key is not widened', async () => {
    expect(await as(userA, (c) => widenSkill(c, userA, 'triage-inbox'))).toBe(true);
    const other = await as(userA, (c) => skillsForAgent(c, userA, otherAgent, new Set()));
    expect(other.map((s) => s.key)).toContain('triage-inbox');
    expect(await as(userA, (c) => widenSkill(c, userA, 'ghost'))).toBe(false);
    expect(await as(userB, (c) => widenSkill(c, userB, 'triage-inbox'))).toBe(false);
  });

  it("treats another user's proposal as unknown", async () => {
    const id = await filedId({ key: 'cross-tenant', agentId: otherAgent });
    expect(await refusalOf(as(userB, (c) => acceptProposal(c, userB, id, {})))).toBe('not_found');
    expect(await as(userB, (c) => decideProposal(c, id, 'rejected'))).toBeNull();
    expect((await as(userA, (c) => getProposal(c, id)))?.status).toBe('pending');
  });
});

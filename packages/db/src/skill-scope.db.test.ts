import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { A, asTenant, dbUrl, fixture } from './__fixtures__/db.js';
import { migrate } from './migrate.js';
import {
  decideProposal,
  fileProposal,
  getProposal,
  listProposals,
  type FileProposalArgs,
} from './skill-proposals.js';
import { skillInstructions, skillsForAgent, userSkills } from './skills.js';

const AGENT = fixture('AG1');
const OTHER_AGENT = fixture('AG2');
const TASK = fixture('TS1');
const MAX_INSTRUCTIONS = 16000;
const PENDING_CAP = 3;
const ULID = /^[0-9A-Z]{26}$/;

const DRAFT: FileProposalArgs = {
  agentId: AGENT,
  taskId: TASK,
  key: 'triage-inbox',
  kind: 'new',
  name: 'Triage inbox',
  description: 'Sort new mail by urgency.',
  instructions: 'Read each new message and label it.',
  baseHash: null,
  fromOutsideContent: false,
};

describe.skipIf(!dbUrl)('skill scope and proposals (integration)', () => {
  let c: pg.Client;
  /** The test client as the pool client type the helpers take. */
  const db = (): pg.PoolClient => c as unknown as pg.PoolClient;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  /** Runs `fn` as `role` for user A in a transaction that is always rolled back. */
  async function asRole(role: string, fn: () => Promise<void>): Promise<void> {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query(`SET LOCAL ROLE ${role}`);
      await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }

  /** Switches the open transaction to another role. */
  async function switchRole(role: string): Promise<void> {
    await c.query('RESET ROLE');
    await c.query(`SET LOCAL ROLE ${role}`);
  }

  /** Stores one custom skill of user A, scoped to `scope` (null: all agents). */
  async function addSkill(key: string, scope: string | null): Promise<void> {
    await c.query(
      `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions, scope_agent_id)
       VALUES ($1, $2, false, $2, 'd', $3, $4)`,
      [A, key, `instructions of ${key}`, scope],
    );
  }

  describe('agent scope', () => {
    it('shows a scoped skill to its agent only, and list and read agree', async () => {
      await asRole('platform_api_skills', async () => {
        await addSkill('scoped-skill', AGENT);
        await addSkill('shared-skill', null);

        const own = await skillsForAgent(db(), A, AGENT, new Set());
        const other = await skillsForAgent(db(), A, OTHER_AGENT, new Set());
        const ownKeys = own.map((s) => s.key);
        const otherKeys = other.map((s) => s.key);
        expect(ownKeys).toContain('scoped-skill');
        expect(ownKeys).toContain('shared-skill');
        expect(otherKeys).not.toContain('scoped-skill');
        expect(otherKeys).toContain('shared-skill');

        expect(await skillInstructions(db(), A, AGENT, 'scoped-skill', new Set())).toBe(
          'instructions of scoped-skill',
        );
        expect(await skillInstructions(db(), A, OTHER_AGENT, 'scoped-skill', new Set())).toBeNull();
        expect(await skillInstructions(db(), A, OTHER_AGENT, 'shared-skill', new Set())).toBe(
          'instructions of shared-skill',
        );
      });
    });

    it('lists every skill when no agent is given', async () => {
      await asRole('platform_api_skills', async () => {
        await addSkill('scoped-skill', AGENT);
        const keys = (await userSkills(db(), A)).map((s) => s.key);
        expect(keys).toContain('scoped-skill');
        const forOther = (await userSkills(db(), A, OTHER_AGENT)).map((s) => s.key);
        expect(forOther).not.toContain('scoped-skill');
      });
    });
  });

  describe('proposal helpers', () => {
    it('files, lists, reads and decides a proposal', async () => {
      await asRole('agent_worker_skills', async () => {
        const filed = await fileProposal(db(), DRAFT);
        expect(filed).toMatchObject({ ok: true });
        const id = (filed as { id: string }).id;
        expect(id).toMatch(ULID);

        const pending = await listProposals(db(), { status: 'pending' });
        expect(pending.map((p) => p.id)).toEqual([id]);
        expect(await listProposals(db(), { status: 'accepted' })).toEqual([]);
        expect(await getProposal(db(), id)).toMatchObject({
          id,
          userId: A,
          agentId: AGENT,
          key: 'triage-inbox',
          kind: 'new',
          baseHash: null,
          status: 'pending',
          decidedAt: null,
        });

        await switchRole('platform_api_skills');
        const decided = await decideProposal(db(), id, 'accepted');
        expect(decided).toMatchObject({ id, status: 'accepted' });
        expect(decided?.decidedAt).toBeInstanceOf(Date);
        expect(await decideProposal(db(), id, 'rejected')).toBeNull();
        expect(await getProposal(db(), fixture('NOPE'))).toBeNull();
      });
    });

    it('returns proposal_cap as a typed result, not a throw', async () => {
      await asRole('agent_worker_skills', async () => {
        for (let i = 0; i < PENDING_CAP; i += 1) {
          expect(await fileProposal(db(), { ...DRAFT, key: `skill-${i}` })).toMatchObject({
            ok: true,
          });
        }
        expect(await fileProposal(db(), { ...DRAFT, key: 'skill-x' })).toEqual({
          ok: false,
          reason: 'proposal_cap',
        });
      });
    });

    it('returns proposal_too_large as a typed result, not a throw', async () => {
      await asRole('agent_worker_skills', async () => {
        const tooLarge = { ...DRAFT, instructions: 'x'.repeat(MAX_INSTRUCTIONS + 1) };
        expect(await fileProposal(db(), tooLarge)).toEqual({
          ok: false,
          reason: 'proposal_too_large',
        });
      });
    });

    it('rethrows an error that is not a refusal', async () => {
      await asRole('agent_worker_skills', async () => {
        await expect(fileProposal(db(), { ...DRAFT, key: 'Bad Key' })).rejects.toMatchObject({
          code: '23514',
        });
      });
    });
  });
});

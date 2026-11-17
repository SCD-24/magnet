import { Code, ConnectError } from '@connectrpc/connect';
import { AgentSkillList, SkillList } from '@magnet/api-contract/skills';
import type { AgentSkill, Skill } from '@magnet/api-contract/skills';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT, admin, agents, getAgent, registryAgent } from './agent-create-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const USER = ulid();
/** An agent the registry no longer knows, so a skill scoped to it is orphaned. */
const GONE = ulid();

/** A stored custom skill; `scope` is its agent, null for every agent. */
interface Stored {
  key: string;
  scope: string | null;
}

let stored: Stored[] = [];

const rowsOf = <T>(rows: T[]) => Promise.resolve({ rows, rowCount: rows.length });

/** Answers the skill statements of the list routes from `stored`; anything else gets no rows. */
function fakePool(): pg.Pool {
  const query = vi.fn((sql: string) => {
    if (sql.includes('runtime.skill_setting')) return rowsOf([]);
    if (sql.includes('scope_agent_id IS NOT NULL')) {
      const scoped = stored.filter((s) => s.scope !== null);
      return rowsOf(scoped.map((s) => ({ key: s.key, scope_agent_id: s.scope })));
    }
    if (sql.startsWith('SELECT key')) {
      const rows = stored.map((s) => ({
        key: s.key,
        builtin: false,
        name: s.key,
        description: 'd',
        instructions: 'i',
      }));
      return rowsOf(rows);
    }
    return rowsOf([]);
  });
  const connect = () => Promise.resolve({ query, release: vi.fn() });
  return { connect } as unknown as pg.Pool;
}

let server: HttpServer;
let base: string;

const call = (path: string): Promise<Response> =>
  fetch(`${base}${path}`, { headers: { authorization: 'Bearer good-a' } });
const list = async (): Promise<Skill[]> =>
  SkillList.parse(await (await call('/v1/me/skills')).json()).skills;
const agentList = async (): Promise<AgentSkill[]> =>
  AgentSkillList.parse(await (await call(`/v1/agents/${AGENT}/skills`)).json()).skills;
const byKey = <T extends { key: string }>(skills: T[], key: string): T => {
  const found = skills.find((s) => s.key === key);
  if (found === undefined) throw new Error(`no skill ${key}`);
  return found;
};

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER }, USER),
      agents,
      agentAdmin: admin,
      pool: fakePool(),
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  stored = [
    { key: 'scoped', scope: AGENT },
    { key: 'unscoped', scope: null },
    { key: 'orphan', scope: GONE },
  ];
  getAgent
    .mockReset()
    .mockImplementation(({ agentId }: { agentId: string }) =>
      agentId === AGENT
        ? Promise.resolve({ ...registryAgent, tools: [] })
        : Promise.reject(new ConnectError('gone', Code.NotFound)),
    );
});

describe('skill list scope', () => {
  it("shows a scoped skill's agent id and name", async () => {
    const res = await call('/v1/me/skills');
    expect(res.status).toBe(HTTP_OK);
    const skill = byKey(await list(), 'scoped');
    expect(skill).toMatchObject({ scope_agent_id: AGENT, scope_agent_name: registryAgent.name });
  });

  it('reads an unscoped skill as null scope fields', async () => {
    const skill = byKey(await list(), 'unscoped');
    expect(skill.scope_agent_id ?? null).toBeNull();
    expect(skill.scope_agent_name ?? null).toBeNull();
  });

  it('gives a deleted agent a null name while the id stays set', async () => {
    const skill = byKey(await list(), 'orphan');
    expect(skill).toMatchObject({ scope_agent_id: GONE, scope_agent_name: null });
  });

  it('omits the scope fields from built-in skills', async () => {
    const builtin = (await list()).find((s) => s.builtin);
    expect(builtin).toBeDefined();
    expect(builtin).not.toHaveProperty('scope_agent_id');
    expect(builtin).not.toHaveProperty('scope_agent_name');
  });

  it('gives an agent its skills with the same scope fields', async () => {
    const skills = await agentList();
    expect(byKey(skills, 'scoped')).toMatchObject({
      scope_agent_id: AGENT,
      scope_agent_name: registryAgent.name,
    });
    expect(byKey(skills, 'unscoped').scope_agent_id ?? null).toBeNull();
    expect(byKey(skills, 'orphan')).toMatchObject({ scope_agent_id: GONE, scope_agent_name: null });
  });
});

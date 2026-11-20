import { alwaysOnSkillKeys, skillsForAgent } from '@magnet/db';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { environmentFacts } from './context-environment.js';
import type { EnvironmentDeps } from './context-environment.js';
import type { SkillSearchClient } from './context-relevant-skills.js';

vi.mock('@magnet/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magnet/db')>()),
  skillsForAgent: vi.fn(),
  alwaysOnSkillKeys: vi.fn(),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const TIMEOUT_MS = 1500;

const skill = (i: number) => ({ key: `k${i}`, name: `Skill ${i}`, description: `Does ${i}.` });
const custom = (n: number) => Array.from({ length: n }, (_, i) => skill(i));

const pool = (() => {
  const client = { query: vi.fn(() => Promise.resolve({ rows: [] })), release: vi.fn() };
  return { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
})();

type Search = SkillSearchClient['search'];

/** A search client answering with these refs (or the given behaviour). */
function client(answer: Search | string[]) {
  const search = vi.fn<Search>(
    typeof answer === 'function'
      ? answer
      : () => Promise.resolve({ hits: answer.map((ref) => ({ ref })) }),
  );
  return { retrieval: { search }, search };
}

const ASK = { skillsGranted: true, query: 'plan the launch', taskId: TASK, threadId: THREAD };

const run = (deps: Partial<EnvironmentDeps>, extra: object = { retrievalEnabled: true }) =>
  environmentFacts({ pool, ...deps }, { userId: USER, agentId: AGENT, ...ASK, ...extra });

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(skillsForAgent).mockReset();
  vi.mocked(alwaysOnSkillKeys).mockReset();
});

const many = (n = 150, always: string[] = ['k7', 'k90', 'k140']) => {
  vi.mocked(skillsForAgent).mockResolvedValue(custom(n));
  vi.mocked(alwaysOnSkillKeys).mockResolvedValue(new Set(always));
};

describe('environmentFacts relevant skills', () => {
  it('leaves 100 custom skills as they are, with no search', async () => {
    many(100);
    const { retrieval, search } = client(['k1']);
    const out = await run({ retrieval });
    expect(out.skills).toEqual(custom(100));
    expect(out).not.toHaveProperty('skillsMore');
    expect(search).not.toHaveBeenCalled();
  });

  it('lists the always-on skills and adds the searched ones in the search order', async () => {
    many();
    const { retrieval, search } = client(['k120', 'k7', 'k3', 'nope', 'k120']);
    const out = await run({ retrieval });
    expect(out.skills).toEqual([7, 90, 140].map(skill));
    expect(out.skillsMore).toBe(147);
    expect(out.relevantSkills).toEqual([120, 3].map(skill));
    const sent = search.mock.calls[0]?.[0];
    expect(sent).toMatchObject({ userId: USER, taskId: TASK, threadId: THREAD, limit: 12 });
    expect(sent).toMatchObject({ query: 'plan the launch', sources: ['skills'] });
    expect(sent?.onlyRefs).toHaveLength(147);
    expect(sent?.onlyRefs).not.toContain('k7');
    expect(sent?.onlyRefs.slice(0, 3)).toEqual(['k0', 'k1', 'k2']);
  });

  it('keeps at most 12 relevant skills and the first 1000 left-out keys', async () => {
    many(1200, []);
    const refs = custom(20).map((s) => s.key);
    const { retrieval, search } = client(refs);
    const out = await run({ retrieval });
    expect(out.relevantSkills).toHaveLength(12);
    expect(search.mock.calls[0]?.[0].onlyRefs).toHaveLength(1000);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('down'))],
    ['says unavailable', () => Promise.resolve({ unavailable: true, hits: [] })],
  ])('lists the first 100 as before when the search %s', async (_name, answer) => {
    many();
    const warn = vi.fn();
    const out = await run({ retrieval: client(answer).retrieval, logger: { warn } });
    expect(out.skills).toEqual(custom(100));
    expect(out).not.toHaveProperty('skillsMore');
    expect(out).not.toHaveProperty('relevantSkills');
  });

  it('lists the first 100 as before when the search takes over 1.5 s', async () => {
    vi.useFakeTimers();
    many();
    const never = () => new Promise<never>(() => undefined);
    const run1 = run({ retrieval: client(never).retrieval });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    const out = await run1;
    expect(out.skills).toEqual(custom(100));
    expect(out).not.toHaveProperty('relevantSkills');
  });

  it.each([
    ['no query', { retrievalEnabled: true, query: undefined }],
    ['a blank query', { retrievalEnabled: true, query: '' }],
    ['retrieval off', { retrievalEnabled: false }],
    ['retrieval unset', {}],
    ['a sub-agent', { retrievalEnabled: true, skillKeys: ['k1'] }],
  ] as [string, { skillKeys?: string[] }][])(
    'makes no search and lists the first 100 as before with %s',
    async (_name, extra) => {
      many();
      const { retrieval, search } = client(['k1']);
      const out = await run({ retrieval }, extra);
      expect(search).not.toHaveBeenCalled();
      expect(alwaysOnSkillKeys).not.toHaveBeenCalled();
      expect(out.skills).toEqual(extra.skillKeys === undefined ? custom(100) : [skill(1)]);
      expect(out).not.toHaveProperty('skillsMore');
    },
  );

  it('lists the first 100 as before with no search client', async () => {
    many();
    const out = await run({});
    expect(out.skills).toEqual(custom(100));
    expect(alwaysOnSkillKeys).not.toHaveBeenCalled();
  });
});

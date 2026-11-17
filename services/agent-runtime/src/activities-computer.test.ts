import { describe, expect, it, vi } from 'vitest';
import { skillsForAgent } from '@magnet/db';
import type pg from 'pg';
import { createRuntimeActivities } from './activities.js';
import type { RuntimeActivityDeps } from './activities.js';

vi.mock('@magnet/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magnet/db')>()),
  skillsForAgent: vi.fn(),
}));

const SKILL = { key: 'summarise', name: 'Summarise', description: 'Shorten a text.' };
const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

const memory = {
  buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }),
};
const described = {
  modelName: 'm',
  toolId: 'T1',
  version: 2,
  action: 'send',
  toolRef: 'T1@2#send',
  description: 'd',
  inputSchemaJson: '{"type":"object"}',
  destination: 'dest',
  credentialHandle: 'h',
};
const REFS = [{ toolId: 'T1', version: 2, actions: ['send'] }];

describe('buildContext computer and files tools', () => {
  const computer = { ...described, modelName: 'click', toolRef: 'computer@1:click' };
  const files = { ...described, modelName: 'files_write', toolRef: 'files@1:write' };
  const run = async (
    extra: Partial<
      Pick<RuntimeActivityDeps, 'computerConfigured' | 'filesConfigured' | 'computerRuntime'>
    >,
    catalog = [described, computer],
    unattended?: true,
  ) => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const client = { query, release: vi.fn() };
    const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    const warn = vi.fn();
    const agents = {
      getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage', tools: REFS }),
    };
    const t = { describeTools: vi.fn().mockResolvedValue({ tools: catalog }) };
    const acts = createRuntimeActivities({
      ...{ pool, memory, agents, tools: t, logger: { warn } },
      ...extra,
    });
    const out = await acts.buildContext({
      ...{ userId: USER, agentId: AGENT, threadId: TASK },
      ...(unattended === undefined ? {} : { unattended }),
    });
    const events = warn.mock.calls.map((c) => (c[0] as { event: string }).event);
    return { out, warn, events };
  };

  it('filters computer@* tools and warns computer.disabled when not configured', async () => {
    const { out, warn, events } = await run({});
    expect(out.tools.map((t) => t.toolRef)).toEqual(['T1@2#send']);
    expect(events).toEqual(['computer.disabled', 'files.disabled', 'computer.disabled']);
    expect(warn.mock.calls[2]?.[0]).toMatchObject({ agentId: AGENT, filtered: 1 });
  });

  it('filters files__* tools and warns files.disabled when COMPUTER_URL is not set', async () => {
    const { out, warn, events } = await run({}, [described, computer, files]);
    expect(out.tools.map((t) => t.toolRef)).toEqual(['T1@2#send']);
    expect(events).toEqual([
      'computer.disabled',
      'files.disabled',
      'computer.disabled',
      'files.disabled',
    ]);
    expect(warn.mock.calls[3]?.[0]).toMatchObject({ agentId: AGENT, filtered: 1 });
  });

  it('offers files@* but not computer@* when the runtime is configured without VMs', async () => {
    const catalog = [described, computer, files];
    const { out, events } = await run(
      { filesConfigured: true, computerConfigured: false },
      catalog,
    );
    expect(out.tools.map((t) => t.toolRef)).toEqual(['T1@2#send', 'files@1:write']);
    expect(events).toEqual(['computer.disabled', 'computer.disabled']);
    expect(out.context.computerUnavailable).toBe(true);
  });

  it('offers computer@* tools and stays quiet when configured', async () => {
    const { out, warn } = await run({ computerConfigured: true, filesConfigured: true });
    expect(out.tools.map((t) => t.toolRef)).toEqual(['T1@2#send', 'computer@1:click']);
    expect(warn).not.toHaveBeenCalled();
    expect(out.context.computerUnavailable).toBeUndefined();
  });

  it('marks the run context so the prompt says computers are unavailable', async () => {
    const { out } = await run({ computerConfigured: false });
    expect(out.context.computerUnavailable).toBe(true);
  });

  it('marks the run context for computer guidance when a computer tool is granted and enabled', async () => {
    const { out } = await run({ computerConfigured: true, filesConfigured: true });
    expect(out.context.computerGuidance).toBe(true);
  });

  it('gives no computer guidance when no computer tool is granted', async () => {
    const { out } = await run({ computerConfigured: true, filesConfigured: true }, [described]);
    expect(out.context.computerGuidance).toBeUndefined();
  });

  it('gives no computer guidance when the computer is disabled and the tool is filtered', async () => {
    const { out } = await run({});
    expect(out.context.computerGuidance).toBeUndefined();
  });

  it('lists the agent skills in the run context when a skills tool survives filtering', async () => {
    vi.mocked(skillsForAgent).mockResolvedValueOnce([SKILL]);
    const skills = { ...described, modelName: 'skills__read', toolRef: 'skills@1:read' };
    const { out } = await run({}, [described, skills]);
    expect(out.context.skills).toEqual([SKILL]);
    const granted = new Set(['T1:send']);
    expect(skillsForAgent).toHaveBeenCalledWith(expect.anything(), USER, AGENT, granted);
  });

  it('leaves skills out and skips the read when no skills tool is offered', async () => {
    vi.mocked(skillsForAgent).mockClear();
    const { out } = await run({});
    expect(out.context).not.toHaveProperty('skills');
    expect(skillsForAgent).not.toHaveBeenCalled();
  });

  it('puts the placement, unattended flag and guidance in the run context', async () => {
    const getComputerSettings = vi.fn().mockResolvedValue({
      isolated: false,
      sharedEnabled: true,
      rootEnabled: false,
    });
    const extra = { computerConfigured: true, computerRuntime: { getComputerSettings } };
    const { out } = await run(extra, undefined, true);
    expect(out.context.computer).toEqual({
      isolated: false,
      sharedEnabled: true,
      rootEnabled: false,
    });
    expect(out.context.unattended).toBe(true);
    expect(out.context.guidance?.length).toBeGreaterThan(0);
  });

  it('leaves placement and unattended unset when neither applies', async () => {
    const { out } = await run({ computerConfigured: true }, [described]);
    expect(out.context).not.toHaveProperty('computer');
    expect(out.context).not.toHaveProperty('unattended');
  });
});

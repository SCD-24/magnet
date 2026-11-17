import { BUILTIN_SKILL_KEYS } from '@magnet/api-contract/skills';
import { SYSTEM_GUIDANCE_SECTIONS } from '@magnet/api-contract/system-guidance';
import { skillsForAgent } from '@magnet/db';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { environmentFacts } from './context-environment.js';
import type { EnvironmentDeps } from './context-environment.js';

vi.mock('@magnet/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magnet/db')>()),
  skillsForAgent: vi.fn(),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const OVERRIDE_KEY = SYSTEM_GUIDANCE_SECTIONS[0]?.key ?? '';

/** A pool whose clients answer the guidance read with `rows` (or reject it). */
function poolWith(rows: { key: string; text: string }[] | Error) {
  const query = vi.fn((sql: string) => {
    if (!sql.includes('user_system_guidance')) return Promise.resolve({ rows: [] });
    return rows instanceof Error ? Promise.reject(rows) : Promise.resolve({ rows });
  });
  const client = { query, release: vi.fn() };
  return { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
}

function setup(over: Partial<EnvironmentDeps> = {}) {
  const warn = vi.fn();
  const deps: EnvironmentDeps = { pool: poolWith([]), logger: { warn }, ...over };
  return { deps, warn };
}

const facts = (
  deps: EnvironmentDeps,
  extra: {
    computerGuidance?: boolean;
    unattended?: boolean;
    skillsGranted?: boolean;
    granted?: ReadonlySet<string>;
  },
) => environmentFacts(deps, { userId: USER, agentId: AGENT, ...extra });

describe('environmentFacts computer placement', () => {
  it('reads the placement when a computer tool is offered', async () => {
    const getComputerSettings = vi
      .fn()
      .mockResolvedValue({ isolated: true, sharedEnabled: false, rootEnabled: true });
    const { deps } = setup({ computerRuntime: { getComputerSettings } });
    const out = await facts(deps, { computerGuidance: true });
    expect(out.computer).toEqual({ isolated: true, sharedEnabled: false, rootEnabled: true });
    expect(getComputerSettings).toHaveBeenCalledWith(
      { userId: USER, agentId: AGENT },
      expect.objectContaining({ timeoutMs: expect.any(Number) as number }),
    );
  });

  it('skips the lookup when no computer tool is offered', async () => {
    const getComputerSettings = vi.fn();
    const { deps } = setup({ computerRuntime: { getComputerSettings } });
    const out = await facts(deps, {});
    expect(out).not.toHaveProperty('computer');
    expect(getComputerSettings).not.toHaveBeenCalled();
  });

  it("is 'unknown' and logs when the lookup fails", async () => {
    const getComputerSettings = vi.fn().mockRejectedValue(new Error('unavailable'));
    const { deps, warn } = setup({ computerRuntime: { getComputerSettings } });
    const out = await facts(deps, { computerGuidance: true });
    expect(out.computer).toBe('unknown');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'computer.settings_unreadable', agentId: AGENT }),
      expect.any(String),
    );
  });

  it("is 'unknown' when no computer-runtime client is wired", async () => {
    const out = await facts(setup().deps, { computerGuidance: true });
    expect(out.computer).toBe('unknown');
  });
});

describe('environmentFacts unattended', () => {
  it('is true only for an unattended task', async () => {
    const { deps } = setup();
    expect((await facts(deps, { unattended: true })).unattended).toBe(true);
    expect(await facts(deps, { unattended: false })).not.toHaveProperty('unattended');
    expect(await facts(deps, {})).not.toHaveProperty('unattended');
  });
});

describe('environmentFacts guidance', () => {
  it('is the defaults when the user has no overrides', async () => {
    const out = await facts(setup().deps, {});
    expect(out.guidance).toEqual(
      SYSTEM_GUIDANCE_SECTIONS.map((s) => ({ key: s.key, text: s.defaultText })),
    );
  });

  it("replaces a section's text with the user's override", async () => {
    const { deps } = setup({ pool: poolWith([{ key: OVERRIDE_KEY, text: 'mine' }]) });
    const out = await facts(deps, {});
    expect(out.guidance?.find((g) => g.key === OVERRIDE_KEY)?.text).toBe('mine');
    expect(out.guidance).toHaveLength(SYSTEM_GUIDANCE_SECTIONS.length);
  });

  it('falls back to the defaults and logs when the read fails', async () => {
    const { deps, warn } = setup({ pool: poolWith(new Error('permission denied')) });
    const out = await facts(deps, {});
    expect(out.guidance?.[0]?.text).toBe(SYSTEM_GUIDANCE_SECTIONS[0]?.defaultText);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'guidance.unreadable' }),
      expect.any(String),
    );
  });
});

describe('environmentFacts skills', () => {
  const SKILL = { key: 'summarise', name: 'Summarise', description: 'Shorten a text.' };

  it('lists the agent skills bounded by the granted tool actions when a skills tool is granted', async () => {
    vi.mocked(skillsForAgent).mockResolvedValueOnce([SKILL]);
    const granted = new Set(['web:fetch']);
    const out = await facts(setup().deps, { skillsGranted: true, granted });
    expect(out.skills).toEqual([SKILL]);
    expect(skillsForAgent).toHaveBeenCalledWith(expect.anything(), USER, AGENT, granted);
  });

  it('is absent and skips the read when no skills tool is granted', async () => {
    vi.mocked(skillsForAgent).mockClear();
    const out = await facts(setup().deps, {});
    expect(out).not.toHaveProperty('skills');
    expect(skillsForAgent).not.toHaveBeenCalled();
  });

  const many = Array.from({ length: 150 }, (_, i) => ({ ...SKILL, key: `k${i}` }));
  const builtins = BUILTIN_SKILL_KEYS.map((key) => ({ ...SKILL, key }));

  it('caps the custom skills at 100', async () => {
    vi.mocked(skillsForAgent).mockResolvedValueOnce(many);
    const out = await facts(setup().deps, { skillsGranted: true });
    expect(out.skills).toEqual(many.slice(0, 100));
  });

  it('lists every built-in first, beyond 100 custom skills', async () => {
    vi.mocked(skillsForAgent).mockResolvedValueOnce([...many, ...builtins]);
    const out = await facts(setup().deps, { skillsGranted: true });
    expect(out.skills).toEqual([...builtins, ...many.slice(0, 100)]);
  });

  it('is undefined and logs when the read fails', async () => {
    vi.mocked(skillsForAgent).mockRejectedValueOnce(new Error('permission denied'));
    const { deps, warn } = setup();
    const out = await facts(deps, { skillsGranted: true });
    expect(out.skills).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'skills.unreadable', agentId: AGENT }),
      expect.any(String),
    );
  });
});

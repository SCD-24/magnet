import { BUILTIN_SKILL_KEYS, ENGINEERING_SKILL_KEYS } from '@magnet/api-contract/skills';
import { SYSTEM_GUIDANCE_SECTIONS } from '@magnet/api-contract/system-guidance';
import { skillInstructions, skillsForAgent } from '@magnet/db';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { environmentFacts } from './context-environment.js';
import type { EnvironmentDeps } from './context-environment.js';

vi.mock('@magnet/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magnet/db')>()),
  skillsForAgent: vi.fn(),
  skillInstructions: vi.fn(),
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
    skillKeys?: string[];
    preloadSkills?: boolean;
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

  it('reads with an empty granted set when the request has none, and preloads with the same set', async () => {
    vi.mocked(skillsForAgent).mockClear().mockResolvedValueOnce([SKILL]);
    vi.mocked(skillInstructions).mockReset().mockResolvedValue(null);
    await facts(setup().deps, { skillsGranted: true, preloadSkills: true });
    const read = vi.mocked(skillsForAgent).mock.calls[0]?.[3];
    expect(read).toEqual(new Set());
    expect(vi.mocked(skillInstructions).mock.calls[0]?.[4]).toBe(read);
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

describe('environmentFacts preloaded skill texts', () => {
  const A = { key: 'a', name: 'A', description: 'First.' };
  const B = { key: 'b', name: 'B', description: 'Second.' };
  const C = { key: 'c', name: 'C', description: 'Third.' };
  const granted = new Set(['web:fetch']);

  /** The skills [A, B, C] listed, and each key's text as `texts` gives it (a rejection throws). */
  const preload = (texts: Record<string, string | null> | Error, extra = {}) => {
    vi.mocked(skillsForAgent).mockResolvedValueOnce([A, B, C]);
    vi.mocked(skillInstructions).mockReset();
    vi.mocked(skillInstructions).mockImplementation((_c, _u, _a, key) =>
      texts instanceof Error ? Promise.reject(texts) : Promise.resolve(texts[key] ?? null),
    );
    const { deps, warn } = setup();
    const out = facts(deps, { skillsGranted: true, granted, preloadSkills: true, ...extra });
    return { out, warn };
  };

  it('reads no text without preloadSkills', async () => {
    vi.mocked(skillsForAgent).mockResolvedValueOnce([A, B]);
    vi.mocked(skillInstructions).mockReset();
    const out = await facts(setup().deps, { skillsGranted: true });
    expect(out.skills).toEqual([A, B]);
    expect(skillInstructions).not.toHaveBeenCalled();
  });

  it('adds the texts that fit, in list order, and passes a null text by', async () => {
    const { out } = preload({ a: 'do a', c: 'do c' });
    expect((await out).skills).toEqual([
      { ...A, instructions: 'do a' },
      B,
      { ...C, instructions: 'do c' },
    ]);
    expect(skillInstructions).toHaveBeenCalledWith(expect.anything(), USER, AGENT, 'a', granted);
  });

  it('leaves every skill list-only when the first text is over the cap', async () => {
    const { out } = preload({ a: 'x'.repeat(48_001), b: 'do b' });
    expect((await out).skills).toEqual([A, B, C]);
    expect(skillInstructions).toHaveBeenCalledTimes(1);
  });

  it('preloads only the prefix that fits: the first text that does not fit ends it', async () => {
    const { out } = preload({ a: 'x'.repeat(40_000), b: 'y'.repeat(9_000), c: 'do c' });
    expect((await out).skills).toEqual([{ ...A, instructions: 'x'.repeat(40_000) }, B, C]);
  });

  it('preloads the engineering skills last and keeps the list order', async () => {
    const listed = [...ENGINEERING_SKILL_KEYS.map((key) => ({ ...A, key })), C];
    vi.mocked(skillsForAgent).mockResolvedValueOnce(listed);
    vi.mocked(skillInstructions)
      .mockReset()
      .mockImplementation((_c, _u, _a, key) =>
        Promise.resolve(key === C.key ? 'do c' : 'x'.repeat(3_400)),
      );
    const out = await facts(setup().deps, { skillsGranted: true, preloadSkills: true });
    expect(out.skills?.map((s) => s.key)).toEqual(listed.map((s) => s.key));
    expect(out.skills?.at(-1)).toEqual({ ...C, instructions: 'do c' });
    expect(out.skills?.[0]).toHaveProperty('instructions');
    expect(out.skills?.at(-2)).not.toHaveProperty('instructions');
  });

  it('returns the plain list and logs once when a text read fails', async () => {
    const { out, warn } = preload(new Error('permission denied'));
    expect((await out).skills).toEqual([A, B, C]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'skills.preload_unreadable', agentId: AGENT }),
      expect.any(String),
    );
  });

  it('filters by the snapshot keys before reading any text', async () => {
    const { out } = preload({ a: 'do a', b: 'do b' }, { skillKeys: ['b'] });
    expect((await out).skills).toEqual([{ ...B, instructions: 'do b' }]);
    expect(skillInstructions).toHaveBeenCalledTimes(1);
  });
});

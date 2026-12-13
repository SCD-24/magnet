import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// #24 and #45: `secrets list` must not call a ticked secret usable when the egress proxy will not
// attach it, which is what it did on a shared computer with root. Fakes only: no database, no value.
const mocks = vi.hoisted(() => ({ list: vi.fn(), attachable: vi.fn(), query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  insertSecretRequest: vi.fn(),
  listUserSecrets: mocks.list,
  listActiveHostSecrets: vi.fn(),
  agentSecretsAttachable: mocks.attachable,
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import { executeSecrets, SECRETS_FAILED_TEXT } from './executor.js';

const WITHHELD = 'withheld_shared_computer';
const NEEDS_WINDOW = 'needs_window';
const row = (over: Record<string, unknown> = {}) => ({
  ...{ name: 'github', host: 'api.github.com', scheme: 'bearer', status: 'set' },
  ...{ id: 'row-1', user_id: 'u1', reason: 'secret-reason' },
  ...{ path_prefixes: [], agent_ids: ['a1'], unscoped_default: false, ...over },
});
const call = () => ({
  ...{ pool: {} as pg.Pool, userId: 'u1', agentId: 'a1', taskId: 't1', action: 'list', input: {} },
});
const listed = async (rows: Record<string, unknown>[]) => {
  mocks.list.mockResolvedValue(rows.map((over) => row(over)));
  const out = await executeSecrets(call());
  return (out as { result: { secrets: Record<string, unknown>[] } }).result.secrets;
};

describe('secrets list on a computer that withholds agent-scoped secrets (#24, #45)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('does not call a ticked secret usable when the proxy will not attach it (#24)', async () => {
    mocks.attachable.mockResolvedValue(false);
    const [got] = await listed([{}]);
    expect(got).toMatchObject({ usable_by_you: false, reason: WITHHELD });
  });

  it('names its own computer first, and never a reset or unticking the agents', async () => {
    mocks.attachable.mockResolvedValue(false);
    const [got] = await listed([{}]);
    const hint = String(got?.['hint']);
    expect(hint.indexOf('own computer')).toBeGreaterThan(-1);
    expect(hint.indexOf('own computer')).toBeLessThan(hint.indexOf('secrets send'));
    expect(hint.toLowerCase()).not.toContain('reset');
    expect(hint.toLowerCase()).not.toContain('untick');
  });

  it('does not promise that secrets send works: it may, with two named exceptions', async () => {
    mocks.attachable.mockResolvedValue(false);
    const [got] = await listed([{}]);
    const hint = String(got?.['hint']);
    expect(hint).toContain('may still');
    expect(hint).not.toMatch(/still carries|always|will work/);
    expect(hint).toContain('sub-agent');
    expect(hint).toContain('asks each time');
  });

  it('asks about the calling agent only, from trusted step state', async () => {
    mocks.attachable.mockResolvedValue(false);
    await listed([{}]);
    expect(mocks.attachable).toHaveBeenCalledWith(expect.anything(), 'a1');
  });

  it('keeps an all-agents secret usable: the proxy still attaches it there', async () => {
    mocks.attachable.mockResolvedValue(false);
    const [got] = await listed([{ agent_ids: [] }]);
    expect(got).toMatchObject({ usable_by_you: true });
    expect(got).not.toHaveProperty('reason');
  });

  it('keeps the more basic reasons first', async () => {
    mocks.attachable.mockResolvedValue(false);
    const got = await listed([{ status: 'pending' }, { status: 'revoked' }, { agent_ids: ['a2'] }]);
    expect(got.map((g) => g['reason'])).toEqual([
      'secret_not_set',
      'secret_revoked',
      'secret_not_attached_to_you',
    ]);
  });

  it('keeps a ticked secret usable where the computer attaches it', async () => {
    mocks.attachable.mockResolvedValue(true);
    const [got] = await listed([{}]);
    expect(got).toMatchObject({ usable_by_you: true });
    expect(got).not.toHaveProperty('reason');
    expect(got).not.toHaveProperty('hint');
  });

  it('asks nothing when no secret is ticked for the agent', async () => {
    await listed([{ agent_ids: [] }, { agent_ids: ['a2'] }, { status: 'pending' }]);
    expect(mocks.attachable).not.toHaveBeenCalled();
  });

  it('fails the call, never "usable", when the placement cannot be read', async () => {
    mocks.attachable.mockRejectedValue(new Error('db down'));
    mocks.list.mockResolvedValue([row()]);
    expect(await executeSecrets(call())).toEqual({ ok: false, text: SECRETS_FAILED_TEXT });
  });

  it('never shows a value, the reason text of the request or another agent', async () => {
    mocks.attachable.mockResolvedValue(false);
    const text = JSON.stringify(await listed([{ agent_ids: ['a1', 'a2'] }]));
    expect(text).not.toContain('secret-reason');
    expect(text).not.toContain('a2');
  });

  describe('a secret that asks the user each time (#45)', () => {
    const ASK = { ask_each_time: true };

    it('is needs_window for an all-agents secret, with a hint', async () => {
      const [got] = await listed([{ ...ASK, agent_ids: [] }]);
      expect(got).toMatchObject({ usable_by_you: false, reason: NEEDS_WINDOW });
      const hint = String(got?.['hint']);
      expect(hint).toContain('asks the user each time');
      expect(hint).toContain('Unattended');
      expect(hint).not.toContain('Until that approval exists');
    });

    it('is needs_window for a ticked secret on a computer that attaches it', async () => {
      mocks.attachable.mockResolvedValue(true);
      const [got] = await listed([ASK]);
      expect(got).toMatchObject({ usable_by_you: false, reason: NEEDS_WINDOW });
    });

    it('is withheld_shared_computer, not needs_window, for a ticked secret under root', async () => {
      mocks.attachable.mockResolvedValue(false);
      const [got] = await listed([ASK]);
      expect(got).toMatchObject({ usable_by_you: false, reason: WITHHELD });
      expect(String(got?.['hint'])).toContain('own computer');
    });

    it('keeps revoked, not set and not attached first, even when it asks each time', async () => {
      mocks.attachable.mockResolvedValue(false);
      const got = await listed([
        { ...ASK, status: 'revoked' },
        { ...ASK, status: 'pending' },
        { ...ASK, agent_ids: ['a2'] },
      ]);
      expect(got.map((g) => g['reason'])).toEqual([
        'secret_revoked',
        'secret_not_set',
        'secret_not_attached_to_you',
      ]);
    });

    it('leaves a secret that does not ask each time usable', async () => {
      const [got] = await listed([{ ask_each_time: false, agent_ids: [] }]);
      expect(got).toMatchObject({ usable_by_you: true });
      expect(got).not.toHaveProperty('hint');
    });

    it('gives a short hint with no value, no reset and no other agent', async () => {
      const text = JSON.stringify(await listed([{ ...ASK, agent_ids: [] }]));
      const hint = String((JSON.parse(text) as Record<string, unknown>[])[0]?.['hint']);
      expect(hint.length).toBeLessThan(120);
      expect(hint.toLowerCase()).not.toContain('reset');
      expect(text).not.toContain('secret-reason');
    });
  });

  it('does not tell a repeat request for an ask-each-time secret that it can use it now (#45 W5)', async () => {
    mocks.list.mockResolvedValue([row({ ask_each_time: true, agent_ids: [] })]);
    const input = { name: 'github', host: 'api.github.com', scheme: 'bearer', reason: 'r' };
    const out = await executeSecrets({ ...call(), action: 'request', input });
    const text = JSON.stringify(out);
    expect(text).toContain('asked each time');
    expect(text).not.toMatch(/you can use it now|carry it automatically|user\.github/);
  });
});

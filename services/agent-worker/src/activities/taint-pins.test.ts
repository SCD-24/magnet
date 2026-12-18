import type { RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import { roundProvenance } from './taint.js';

const scope = (enforced: boolean) => ({
  tools: [],
  gateEnforced: vi.fn(() => Promise.resolve(enforced)),
});
const contextWith = (extra: Partial<RunContext>): RunContext => ({
  turns: [],
  memoryItems: [],
  ...extra,
});
const pin = (tainted: boolean) => ({ title: 'T', text: 'x', tainted });

describe('roundProvenance with pins', () => {
  it('marks a task of an agent with an untrusted pin as having read outside content in enforce', async () => {
    const ctx = scope(true);
    const context = contextWith({ pinned: [pin(false), pin(true)] });
    expect((await roundProvenance([], ctx, { context })).taint).toEqual(['web']);
    expect(ctx.gateEnforced).toHaveBeenCalledOnce();
  });

  it('adds nothing for an untrusted pin when the gate is not in enforce, as for a turn', async () => {
    const turn = {
      role: 'user' as const,
      text: 'hi',
      createdAt: '2026-01-01T00:00:00Z',
      taint: ['web'],
    };
    const pinOnly = contextWith({ pinned: [pin(true)] });
    const turnOnly = contextWith({ turns: [turn] });
    expect((await roundProvenance([], scope(false), { context: pinOnly })).taint).toEqual([]);
    expect((await roundProvenance([], scope(false), { context: turnOnly })).taint).toEqual([]);
  });

  it('never adds taint for a trusted pin; the mode is read once, for taintComplete only', async () => {
    const ctx = scope(true);
    const context = contextWith({ pinned: [pin(false)] });
    expect((await roundProvenance([], ctx, { context })).taint).toEqual([]);
    expect(ctx.gateEnforced).toHaveBeenCalledOnce();
  });

  it('leaves a sub-agent context without pins as it was', async () => {
    const ctx = scope(true);
    const context = contextWith({ subAgent: { depth: 1, maxDepth: 2, tools: [] } });
    expect(await roundProvenance([], ctx, { context, taint: ['vm'], taintComplete: true })).toEqual(
      {
        taint: ['vm'],
        origin: [],
        taintComplete: true,
      },
    );
  });
});

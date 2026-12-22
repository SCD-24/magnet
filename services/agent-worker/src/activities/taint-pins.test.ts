import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import { roundProvenance, storedTaint } from './taint.js';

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

describe('storedTaint', () => {
  const turn = (taint?: string[]) => ({
    role: 'agent' as const,
    text: 'old',
    createdAt: '2026-01-01T00:00:00Z',
    ...(taint === undefined ? {} : { taint }),
  });
  const fetchTool = { modelName: 'web__fetch', toolId: 'web_fetch' } as AgentTool;
  const fetched = [
    {
      role: 'assistant' as const,
      blocks: [{ type: 'tool_use' as const, id: 'u1', name: 'web__fetch', input: {} }],
    },
    {
      role: 'user' as const,
      blocks: [{ type: 'tool_result' as const, toolUseId: 'u1', content: 'p', isError: false }],
    },
  ];
  const ctx = { tools: [fetchTool] };

  it('is empty for a clean step', () => {
    expect(storedTaint([], ctx, { context: contextWith({ turns: [turn()] }) })).toEqual([]);
  });

  it('adds the labels of every context turn', () => {
    const context = contextWith({ turns: [turn(['web']), turn(['mcp']), turn([])] });
    expect(storedTaint([], ctx, { context })).toEqual(['web', 'mcp']);
  });

  it('adds web for one tainted pin among clean ones, and nothing for clean pins', () => {
    expect(
      storedTaint([], ctx, { context: contextWith({ pinned: [pin(false), pin(true)] }) }),
    ).toEqual(['web']);
    expect(storedTaint([], ctx, { context: contextWith({ pinned: [pin(false)] }) })).toEqual([]);
  });

  it('keeps the labels of tool results and inherited taint, once each', () => {
    const input = { context: contextWith({ turns: [turn(['web'])] }), taint: ['vm', 'web'] };
    expect(storedTaint(fetched, ctx, input)).toEqual(['web', 'vm']);
  });

  it('does not read the gate: it takes no gate scope and gives the same labels in every mode', async () => {
    const context = contextWith({ turns: [turn(['web'])], pinned: [pin(true)] });
    const gate = scope(false);
    expect((await roundProvenance([], gate, { context })).taint).toEqual([]);
    expect(storedTaint([], ctx, { context })).toEqual(['web']);
    expect(gate.gateEnforced).toHaveBeenCalledOnce();
  });
});

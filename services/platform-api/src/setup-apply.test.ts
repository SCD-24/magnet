import type { AgentToolGrant } from '@magnet/api-contract';
import { describe, expect, it } from 'vitest';
import { addSetup, removeSetup, switchSetup } from './setup-apply.js';

const grant = (toolId: string, version: number, actions: string[]): AgentToolGrant => ({
  tool_id: toolId,
  version,
  actions,
});

const CURRENT = [grant('files', 3, ['read']), grant('web', 1, ['search'])];
const DEV = [grant('files', 5, ['read', 'write']), grant('shell', 2, ['run'])];

describe('addSetup', () => {
  it('adds the missing actions and tools and lists exactly what it added', () => {
    const { tools, added } = addSetup(CURRENT, DEV);
    expect(tools).toEqual([
      grant('files', 3, ['read', 'write']),
      grant('web', 1, ['search']),
      grant('shell', 2, ['run']),
    ]);
    expect(added).toEqual([
      { tool_id: 'files', actions: ['write'] },
      { tool_id: 'shell', actions: ['run'] },
    ]);
  });

  it('adds nothing when the agent already holds every action, and leaves its input alone', () => {
    const before = structuredClone(CURRENT);
    expect(addSetup(CURRENT, [grant('files', 9, ['read'])])).toEqual({ tools: CURRENT, added: [] });
    addSetup(CURRENT, DEV);
    expect(CURRENT).toEqual(before);
  });
});

describe('removeSetup', () => {
  it('subtracts exactly the added actions and drops a tool left empty', () => {
    const { tools, added } = addSetup(CURRENT, DEV);
    expect(removeSetup(tools, added)).toEqual(CURRENT);
  });

  it('keeps an action the user added to the same tool, and never adds anything back', () => {
    const { tools, added } = addSetup(CURRENT, DEV);
    const edited = tools
      .filter((t) => t.tool_id !== 'web')
      .map((t) => (t.tool_id === 'shell' ? { ...t, actions: [...t.actions, 'kill'] } : t));
    expect(removeSetup(edited, added)).toEqual([
      grant('files', 3, ['read']),
      grant('shell', 2, ['kill']),
    ]);
  });
});

describe('switchSetup', () => {
  it('subtracts the old setup before it adds the new one', () => {
    const applied = addSetup(CURRENT, DEV);
    const next = switchSetup(applied.tools, applied, { tools: [grant('shell', 4, ['run'])] });
    expect(next.tools).toEqual([...CURRENT, grant('shell', 4, ['run'])]);
    expect(next.added).toEqual([{ tool_id: 'shell', actions: ['run'] }]);
    expect(next.removed).toEqual(applied.added);
  });

  it('adds nothing for General and reports only what the allowlist still held', () => {
    const applied = addSetup(CURRENT, DEV);
    const withoutShell = applied.tools.filter((t) => t.tool_id !== 'shell');
    expect(switchSetup(withoutShell, applied, undefined)).toEqual({
      tools: CURRENT,
      added: [],
      removed: [{ tool_id: 'files', actions: ['write'] }],
    });
    expect(switchSetup(CURRENT, undefined, undefined)).toEqual({
      tools: CURRENT,
      added: [],
      removed: [],
    });
  });
});

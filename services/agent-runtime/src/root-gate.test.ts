import { describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '@magnet/runtime-contracts';
import { withoutUnenabledRoot } from './root-gate.js';

const tool = (toolRef: string): AgentTool =>
  ({ toolRef, modelName: toolRef.split(':')[1] }) as unknown as AgentTool;
const exec = tool('computer@1:exec');
const root = tool('computer@1:exec_root');
const tools = [exec, root, tool('computer@1:click')];
const ids = { userId: 'u', agentId: 'a' };

const gate = (settings: unknown) => {
  const warn = vi.fn();
  const getComputerSettings = vi.fn().mockImplementation(() => settings);
  return {
    warn,
    run: (list: AgentTool[]) =>
      withoutUnenabledRoot(
        { computerRuntime: { getComputerSettings }, logger: { warn } },
        list,
        ids,
      ),
    getComputerSettings,
  };
};

describe('withoutUnenabledRoot', () => {
  it('hides exec_root only, keeping exec and other actions, when root is off', async () => {
    const g = gate(Promise.resolve({ isolated: true, sharedEnabled: false, rootEnabled: false }));
    expect(await g.run(tools)).toEqual([exec, tools[2]]);
    expect(g.warn).toHaveBeenCalledTimes(1);
  });

  it('offers exec_root when root is on', async () => {
    const g = gate(Promise.resolve({ isolated: true, sharedEnabled: false, rootEnabled: true }));
    expect(await g.run(tools)).toEqual(tools);
  });

  it('hides exec_root when the field is missing', async () => {
    const g = gate(Promise.resolve({ isolated: true, sharedEnabled: false }));
    expect(await g.run(tools)).toEqual([exec, tools[2]]);
  });

  it('hides exec_root when the settings lookup fails', async () => {
    const g = gate(Promise.reject(new Error('down')));
    expect(await g.run(tools)).toEqual([exec, tools[2]]);
  });

  it('hides exec_root when no computer-runtime client is wired', async () => {
    expect(await withoutUnenabledRoot({}, tools, ids)).toEqual([exec, tools[2]]);
  });

  it('skips the lookup when exec_root is not among the tools', async () => {
    const g = gate(Promise.resolve({ rootEnabled: false }));
    expect(await g.run([exec])).toEqual([exec]);
    expect(g.getComputerSettings).not.toHaveBeenCalled();
  });
});

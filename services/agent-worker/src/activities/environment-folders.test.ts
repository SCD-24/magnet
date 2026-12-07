import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { stableContext, volatileContext } from './prompt-context.js';

const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

const tool = (toolId: string, action: string): AgentTool =>
  ({
    modelName: `${toolId}_${action}`,
    toolRef: `${toolId}@1:${action}`,
    toolId,
    action,
  }) as AgentTool;

const EXEC = tool('computer', 'exec');
const FILES = tool('files', 'write');
const base: RunContext = { turns: [], memoryItems: [] };
const MOUNTED = { isolated: false, sharedEnabled: false };
const ABSENT = { isolated: true, sharedEnabled: false };

const env = (tools: AgentTool[]) => ({ tools, agentId: AGENT, taskId: TASK });
const stable = (context: RunContext, tools: AgentTool[]) => stableContext(context, env(tools));

const OWN = `Your own folder is /shared/agents/${AGENT}/.`;
const LIMIT =
  'In /shared you can write only inside your own folder and inside /shared/rooms/<roomId>/ of rooms you belong to.';
const RELATIVE = `In the files tool, a path without a leading / is inside your own folder (agents/${AGENT}/ of the user's shared files).`;
const SCRATCH = 'Put temporary files in ~/scratch/<task id>/';

describe('own shared folder in the environment block', () => {
  it('names the folder, the write limit and where relative files paths go', () => {
    const text = stable({ ...base, computer: MOUNTED }, [EXEC, FILES]);
    expect(text).toContain(OWN);
    expect(text).toContain(LIMIT);
    expect(text).toContain(RELATIVE);
  });

  it('is conditional when placement could not be checked', () => {
    const text = stable({ ...base, computer: 'unknown' }, [EXEC]);
    expect(text).toContain(`If /shared is available, your own folder is /shared/agents/${AGENT}/`);
    expect(text).not.toContain(OWN);
  });

  it('names no /shared folder on a computer without /shared, but keeps the files folder', () => {
    const text = stable({ ...base, computer: ABSENT }, [EXEC, FILES]);
    expect(text).not.toContain('/shared/agents/');
    expect(text).not.toContain('/rooms/<roomId>/');
    expect(text).toContain(RELATIVE);
    expect(text).toContain('That folder is not on your computer.');
  });

  it('speaks only of the files tool for an agent with no computer', () => {
    const text = stable(base, [FILES]);
    expect(text).toContain(RELATIVE);
    expect(text).toContain(
      'It can write only there and, if your settings give you shared files, in /rooms/<roomId>/ of rooms you belong to.',
    );
    expect(text).not.toContain('/shared/');
    expect(text).not.toContain('~/scratch');
  });

  it('says nothing about folders with neither a computer nor the files tool', () => {
    expect(stable(base, [])).not.toMatch(/own folder|scratch/);
  });
});

describe('scratch folder', () => {
  it('states the rule in the stable context without the task id', () => {
    const text = stable({ ...base, computer: ABSENT }, [EXEC]);
    expect(text).toContain(SCRATCH);
    expect(text).toContain('create it with mkdir -p');
    expect(text).toContain('wiped automatically when the task ends');
    expect(text).toContain('Never put temporary files in /shared.');
    expect(text).not.toContain(TASK);
  });

  it('gives the path of this task in the task context', () => {
    const text = volatileContext(base, env([EXEC]));
    expect(text).toContain(`Your scratch folder for this task is ~/scratch/${TASK}/.`);
  });

  it('is not mentioned without exec', () => {
    expect(volatileContext(base, env([FILES]))).not.toContain('scratch');
  });
});

describe('sub-agents', () => {
  const sub = { depth: 1, maxDepth: 2, tools: [] };

  it('are told the same folders when they have no working folder of their own', () => {
    const context: RunContext = { ...base, computer: MOUNTED, subAgent: sub };
    expect(stable(context, [EXEC])).toContain(OWN);
    expect(volatileContext(context, env([EXEC]))).toContain(`~/scratch/${TASK}/`);
  });

  it('with a working folder are not told to write anywhere else', () => {
    const subAgent = { ...sub, workspace: { path: '/home/u/.sub-agents/s1' } };
    const context: RunContext = { ...base, computer: MOUNTED, subAgent };
    const text = `${stable(context, [EXEC, FILES])}\n${volatileContext(context, env([EXEC]))}`;
    expect(text).not.toContain('/shared/agents/');
    expect(text).not.toContain('~/scratch');
  });
});

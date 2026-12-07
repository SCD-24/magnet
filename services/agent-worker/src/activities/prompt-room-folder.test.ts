import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { volatileContext } from './prompt-context.js';

const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

const tool = (toolId: string, action: string): AgentTool =>
  ({
    modelName: `${toolId}_${action}`,
    toolRef: `${toolId}@1:${action}`,
    toolId,
    action,
  }) as AgentTool;

const EXEC = tool('computer', 'exec');
const FILES = tool('files', 'write');
const room: RunContext = {
  turns: [],
  memoryItems: [],
  roomMembers: [{ handle: 'coord', title: 'C', description: 'd', self: true }],
};
const MOUNTED = { isolated: true, sharedEnabled: true };

const text = (context: RunContext, tools: AgentTool[]) =>
  volatileContext(context, { tools, threadId: ROOM });

const OUTPUT = "Put the room's shared output in the room's folder";

describe('room folder in the room members block', () => {
  it('names the VM path and the files tool path', () => {
    expect(text({ ...room, computer: MOUNTED }, [EXEC, FILES])).toContain(
      `${OUTPUT}: /shared/rooms/${ROOM}/ (files tool: /rooms/${ROOM}/).`,
    );
  });

  it('names only the files tool path without a computer, and hedges', () => {
    const out = text(room, [FILES]);
    expect(out).toContain(`${OUTPUT}: /rooms/${ROOM}/ in the files tool.`);
    expect(out).toContain('This needs shared files, which could not be checked');
    expect(out).not.toContain('/shared/rooms/');
  });

  it('names only the VM path without the files tool', () => {
    const out = text({ ...room, computer: MOUNTED }, [EXEC]);
    expect(out).toContain(`${OUTPUT}: /shared/rooms/${ROOM}/.`);
    expect(out).not.toContain('files tool:');
  });

  it.each([
    ['shared files are off', { ...room, computer: { isolated: true, sharedEnabled: false } }],
    [
      'a sub-agent has its own working folder',
      { ...room, subAgent: { depth: 1, maxDepth: 2, tools: [], workspace: { path: '/p' } } },
    ],
    ['the turn is not in a room', { turns: [], memoryItems: [], computer: MOUNTED }],
  ] satisfies [string, RunContext][])('is absent when %s', (_why, context) => {
    expect(text(context, [EXEC, FILES])).not.toContain(OUTPUT);
  });

  it('is absent with neither a computer nor the files tool', () => {
    expect(text(room, [])).not.toContain(OUTPUT);
  });
});

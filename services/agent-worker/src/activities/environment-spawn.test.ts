import {
  AGENT_MESSAGE_TOOL_REF,
  type AgentTool,
  DELEGATE_TOOL_REF,
  DESKTOP_INPUT_ACTIONS,
  type RunContext,
  SPAWN_SUBAGENT_TOOL_REF,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import {
  CHOICE_DELEGATE,
  CHOICE_MESSAGE,
  CHOICE_SUBAGENT,
  environmentBlock,
} from './environment-block.js';
import { SPAWN_GUIDANCE, SPAWN_ROOM_RULE } from './environment-rules.js';

const base: RunContext = { turns: [], memoryItems: [] };
const room: RunContext = {
  ...base,
  roomMembers: [{ handle: 'w', title: 'W', description: 'd', self: true }],
};

function tool(toolId: string, action: string, toolRef?: string): AgentTool {
  return {
    ...{
      modelName: `${toolId}_${action}`,
      toolRef: toolRef ?? `${toolId}@1:${action}`,
      toolId,
      action,
    },
    ...{ version: 1, description: '', inputSchema: {}, destination: '', credentialHandle: '' },
  };
}

const SPAWN = tool('magnet', 'spawn_subagent', SPAWN_SUBAGENT_TOOL_REF);
const DELEGATE = tool('magnet', 'delegate_task', DELEGATE_TOOL_REF);
const MESSAGE = tool('magnet', 'send_agent_message', AGENT_MESSAGE_TOOL_REF);
const EXEC = tool('computer', 'exec');
const READ = tool('files', 'read');
const CHOOSE = 'To choose: use ';
const SKILLS_NEED = 'skills need their tools.';
const GRANT_PLAIN = `Leave out tools and skills to give it all of these; ${SKILLS_NEED}`;
const GRANT_DESKTOP = `Leave out tools and skills to give it all of these except the mouse and keyboard actions; ${SKILLS_NEED}`;
const GRANT_ROOM = `Leave out tools and skills to give it all of these except the rooms tool; ${SKILLS_NEED}`;
const SPAWN_SIZE_LIMIT = 1445;

describe('environmentBlock spawn choice', () => {
  it('says the choosing line when spawn_subagent is the only agent tool', () => {
    const text = environmentBlock({ tools: [SPAWN, EXEC], context: base });
    expect(text).toContain(
      'To choose: use spawn_subagent for a part of this task, done with your own tools.',
    );
    expect(text).toContain(CHOICE_SUBAGENT);
  });

  it('contrasts spawn with delegate, in the order the clauses are said', () => {
    const text = environmentBlock({ tools: [SPAWN, DELEGATE], context: base });
    const line = text.split('\n').find((l) => l.startsWith(CHOOSE)) ?? '';
    const sub = 'spawn_subagent for a part of this task, done with your own tools';
    const delegate =
      'delegate_task to hand a task to another agent that is better suited, and wait for its answer';
    expect(line).toContain(sub);
    expect(line).toContain(delegate);
    expect(line.indexOf(sub)).toBeLessThan(line.indexOf(delegate));
  });

  it('says no choosing line for one other agent tool without spawn', () => {
    const text = environmentBlock({ tools: [DELEGATE], context: base });
    expect(text).not.toContain(CHOOSE);
  });

  it('still says the choosing line for two other agent tools without spawn', () => {
    const text = environmentBlock({ tools: [DELEGATE, MESSAGE], context: base });
    expect(text).toContain(`${CHOOSE}${CHOICE_DELEGATE}; ${CHOICE_MESSAGE}.`);
  });
});

describe('environmentBlock spawn guidance', () => {
  it('SPAWN_GUIDANCE gives a concrete example and no digit', () => {
    expect(SPAWN_GUIDANCE).toContain('For example:');
    expect(SPAWN_GUIDANCE).not.toMatch(/\d/);
  });

  it('adds the room line after SPAWN_GUIDANCE in a room turn only', () => {
    const inRoom = environmentBlock({ tools: [SPAWN, EXEC], context: room });
    expect(inRoom).toContain(SPAWN_ROOM_RULE);
    expect(inRoom.indexOf(SPAWN_ROOM_RULE)).toBe(
      inRoom.indexOf(SPAWN_GUIDANCE) + SPAWN_GUIDANCE.length + 1,
    );
    expect(environmentBlock({ tools: [SPAWN, EXEC], context: base })).not.toContain(
      SPAWN_ROOM_RULE,
    );
  });

  it('says the default grant after the grant rows, plain without a desktop action', () => {
    const text = environmentBlock({ tools: [SPAWN, EXEC, READ], context: base });
    expect(text).toContain(GRANT_PLAIN);
    expect(text).not.toContain('mouse and keyboard actions');
    expect(text.indexOf(GRANT_PLAIN)).toBeGreaterThan(text.indexOf('- files: read'));
  });

  it('adds the mouse-and-keyboard exception when a desktop input action is granted', () => {
    const click = tool('computer', DESKTOP_INPUT_ACTIONS[0] ?? 'click');
    const text = environmentBlock({ tools: [SPAWN, EXEC, click], context: base });
    expect(text).toContain(GRANT_DESKTOP);
    expect(text).not.toContain(GRANT_PLAIN);
    expect(text.indexOf(GRANT_DESKTOP)).toBeGreaterThan(text.indexOf('- computer:'));
  });

  it('says the rooms tool is left out in a room turn only', () => {
    const inRoom = environmentBlock({ tools: [SPAWN, EXEC, READ], context: room });
    expect(inRoom).toContain(GRANT_ROOM);
    expect(environmentBlock({ tools: [SPAWN, EXEC, READ], context: base })).not.toContain(
      'except the rooms tool',
    );
  });

  it('names both exceptions in a room turn with a desktop action', () => {
    const click = tool('computer', DESKTOP_INPUT_ACTIONS[0] ?? 'click');
    const text = environmentBlock({ tools: [SPAWN, EXEC, click], context: room });
    expect(text).toContain(
      `give it all of these except the rooms tool and the mouse and keyboard actions; ${SKILLS_NEED}`,
    );
  });

  it('keeps the spawn lines within the size limit for the fixed fixture', () => {
    const withSpawn = environmentBlock({ tools: [SPAWN, EXEC, READ], context: base });
    const without = environmentBlock({ tools: [EXEC, READ], context: base });
    expect(withSpawn.length - without.length).toBeLessThanOrEqual(SPAWN_SIZE_LIMIT);
  });
});

import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import {
  ASK_USER_CHANNEL_NOTICE,
  ASK_USER_NOTICE,
  ASK_USER_REFUSED_NOTICE,
  askUserBlock,
} from './ask-user-block.js';
import { unattendedBlock } from './environment-block.js';
import { stableContext, volatileContext } from './prompt-context.js';

const base: RunContext = { turns: [], memoryItems: [] };

function tool(toolId: string, action: string): AgentTool {
  return {
    ...{ modelName: toolId, toolRef: `${toolId}@1:${action}`, toolId, action },
    ...{ version: 1, description: '', inputSchema: {}, destination: '', credentialHandle: '' },
  };
}

const ask = [tool('ask_user', 'ask')];
const NOTICES = [ASK_USER_NOTICE, ASK_USER_CHANNEL_NOTICE, ASK_USER_REFUSED_NOTICE];

describe('ask_user prompt block (#958)', () => {
  it('tells a web or room turn how to ask, in the task context only', () => {
    const context: RunContext = { ...base, replySurface: 'web' };
    expect(volatileContext(context, { tools: ask })).toContain(ASK_USER_NOTICE);
    expect(stableContext(context, { tools: ask })).not.toContain(ASK_USER_NOTICE);
  });

  it('tells a channel turn not to call ask_user, and not how to ask', () => {
    const text = volatileContext({ ...base, replySurface: 'channel' }, { tools: ask });
    expect(text).toContain(ASK_USER_CHANNEL_NOTICE);
    expect(text).not.toContain(ASK_USER_NOTICE);
  });

  it('asks a channel user a sentence that names the choices, the pick first', () => {
    expect(ASK_USER_CHANNEL_NOTICE).toContain('Name the choices in that sentence, your pick first');
    expect(ASK_USER_CHANNEL_NOTICE.length).toBeLessThan(500);
    // the example marks the pick in brackets so a model does not copy "my pick" as an option name
    expect(ASK_USER_CHANNEL_NOTICE).toContain('staging (my pick) or production?');
    expect(ASK_USER_CHANNEL_NOTICE).not.toContain('staging, my pick');
  });

  it('tells a turn with no surface what to do when the ask is refused', () => {
    const text = volatileContext(base, { tools: ask });
    expect(text).toContain(ASK_USER_REFUSED_NOTICE);
    expect(text).not.toContain(ASK_USER_NOTICE);
  });

  it('leaves the block to the unattended block, which names ask_user', () => {
    const context: RunContext = { ...base, replySurface: 'web', unattended: true };
    expect(askUserBlock(context, ask)).toBe('');
    expect(unattendedBlock(context, ask)).toContain('ask_user (nobody is there');
  });

  it('is empty when ask_user is not offered', () => {
    const others = [tool('files', 'read'), tool('ask_user', 'other')];
    for (const replySurface of ['web', 'channel', undefined] as const) {
      const context: RunContext = { ...base, replySurface };
      expect(askUserBlock(context, [])).toBe('');
      expect(askUserBlock(context, others)).toBe('');
      expect(volatileContext(context)).not.toContain('ask_user');
    }
  });

  it('keeps the long notice under 800 characters', () => {
    expect(ASK_USER_NOTICE.length).toBeLessThan(800);
  });

  it('names the tool by its id, so a rename breaks here', () => {
    for (const notice of NOTICES) expect(notice).toContain('ask_user');
  });
});

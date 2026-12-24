import type { AgentTool, ModelMessage, RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { stableContext, volatileContext } from './prompt-context.js';
import { decisionsBlock, pinnedBlock } from './prompt-knowledge.js';
import { requestContext } from './prompt-parts.js';
import { input } from './step-input-fixture.js';

const tools = [{ modelName: 'rooms_list', toolId: 'rooms', action: 'list' } as AgentTool];
const agent: RunContext = {
  turns: [],
  memoryItems: [{ kind: 'fact', content: 'likes tea', scope: 'user' }],
  computerUnavailable: true,
  webSearchNeedsKey: true,
};
const pinned = [{ title: 'Guide', text: 'Use short words.', tainted: true }];
const relevantSkills = [{ key: 'deploy', name: 'Deploy', description: 'Ship it.' }];
const RELEVANT = 'Skills that fit this task:\n- deploy: Deploy - Ship it.';

describe('stableContext with pins', () => {
  it('puts the pinned block last, after everything that was there before', () => {
    const before = stableContext(agent, { tools });
    const text = stableContext({ ...agent, pinned }, { tools });
    expect(text).toBe(`${before}\n\n${pinnedBlock(pinned)}`);
  });

  it('puts the decision records before the pinned block and after everything else', () => {
    const decisions = [
      { id: '01ARZ3NDEKTSV4RRFFQ69G5FB1', text: 'Use Postgres.', createdAt: 't', taint: [] },
    ];
    const before = stableContext(agent, { tools });
    const text = stableContext({ ...agent, pinned, decisions }, { tools });
    const expected = [before, decisionsBlock(decisions), pinnedBlock(pinned)].join('\n\n');
    expect(text).toBe(expected);
    expect(stableContext({ ...agent, decisions: [] }, { tools })).toBe(before);
  });

  it('is byte-identical to a context built without the fields when there are none', () => {
    const plain = stableContext(agent, { tools });
    expect(stableContext({ ...agent, pinned: [] }, { tools })).toBe(plain);
    expect(stableContext({ ...agent, relevantSkills, skillsMore: 0 }, { tools })).toBe(plain);
    expect(volatileContext({ ...agent, pinned: [], relevantSkills: [] })).toBe(
      volatileContext(agent),
    );
  });
});

describe('relevant skills', () => {
  it('sit in the task context right after the known facts, not in the stable one', () => {
    const context = { ...agent, relevantSkills, skillsMore: 4 };
    const parts = volatileContext(context, { tools }).split('\n\n');
    expect(parts[0]).toBe('Known facts:\n- likes tea');
    expect(parts[1]).toBe(RELEVANT);
    expect(stableContext(context, { tools })).not.toContain('Skills that fit this task');
  });
});

describe('a legacy resume with pins and relevant skills', () => {
  it('sends the task context first, then the stable context ending in the pins', () => {
    const context = { ...input.context, pinned, relevantSkills, skillsMore: 2 };
    const messages: ModelMessage[] = [{ role: 'user', blocks: [{ type: 'text', text: 'hi' }] }];
    const legacy = { ...input, context, resume: { messages, pending: [] } };
    const text = requestContext(legacy);
    expect(text.startsWith(volatileContext(context, legacy))).toBe(true);
    expect(text).toContain(RELEVANT);
    expect(text.endsWith(pinnedBlock(pinned))).toBe(true);
  });
});

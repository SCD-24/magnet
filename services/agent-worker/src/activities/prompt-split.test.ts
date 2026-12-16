/**
 * The split of the model prompt into a shared base (`system`, from the tools alone) and the agent's
 * profile and own context (`context`), #16. The fixtures in `__fixtures__/prompt-split/` were
 * rendered from the code before the split: they prove every line still reaches the model, and that
 * messages and tools are byte-identical.
 */
import { readFileSync } from 'node:fs';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { environmentBlock } from './environment-block.js';
import { sharedBaseBlock } from './prompt-base.js';
import { GOLDEN_SCENARIOS, tool, type GoldenScenario } from './prompt-golden-fixture.js';
import { profileBlock } from './prompt-parts.js';
import { firstChangedLayer, prefixLayers } from './prefix-layers.js';
import { buildGenerateRequest } from './step-request.js';

interface Before {
  system: string;
  context: string;
  messages: unknown;
  tools: unknown;
}

const WRAPPERS = new Set(['<your_environment>', '</your_environment>']);

function before(name: string): Before {
  const url = new URL(`./__fixtures__/prompt-split/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as Before;
}

function render(s: GoldenScenario) {
  return buildGenerateRequest(s.input, undefined, s.routines, s.toolRoundCap);
}

/** The non-empty lines of both fields without the block wrappers, sorted: the prompt by meaning. */
function lines(req: { system: string; context: string }): string[] {
  return [req.system, req.context]
    .flatMap((text) => text.split('\n'))
    .filter((line) => line.trim() !== '' && !WRAPPERS.has(line))
    .sort();
}

const named = (name: string) => GOLDEN_SCENARIOS.find((s) => s.name === name)!;

describe('golden equivalence with the prompt before the split', () => {
  it('covers at least fifteen inputs', () => {
    expect(GOLDEN_SCENARIOS.length).toBeGreaterThanOrEqual(15);
  });

  it.each(GOLDEN_SCENARIOS.map((s) => [s.name, s] as const))(
    '%s: same lines, same messages, same tools',
    (name, scenario) => {
      const old = before(name);
      const req = render(scenario);
      expect(lines(req)).toEqual(lines(old));
      expect(JSON.parse(JSON.stringify(req.messages))).toEqual(old.messages);
      expect(JSON.parse(JSON.stringify(req.tools))).toEqual(old.tools);
    },
  );

  it('keeps the legacy resume order: profile, then the task context, then the stable context', () => {
    const { context } = render(named('legacy-resume-unattended'));
    const at = [
      'Be brief and exact.',
      'Ship the report.',
      'Known facts:',
      'Placement changes apply',
    ].map((t) => context.indexOf(t));
    expect(context.startsWith('You are @coord (Coordinator).\n\nBe brief and exact.')).toBe(true);
    expect(at.every((n, k) => n >= 0 && (k === 0 || n > (at[k - 1] ?? 0)))).toBe(true);
  });

  it('puts the identity line first in context, and no blank block when the profile is empty', () => {
    expect(render(named('no-tools')).context.split('\n')[0]).toBe('You are @coord (Coordinator).');
    expect(
      render(named('empty-instructions-no-self')).context.startsWith('<your_environment>'),
    ).toBe(true);
    expect(
      render(named('exec-root-isolated')).context.startsWith('You are @coord (Coordinator).\n\n<'),
    ).toBe(true);
  });
});

describe('the base is built from the tools alone (P1)', () => {
  const sameTools = [...named('computer-all-actions').input.tools];
  const marks = {
    ...{ user: 'USER-MARK-1', agent: 'AGENT-MARK-1', handle: 'handlemark', title: 'TitleMark' },
    ...{ instr: 'INSTRUCTIONS-MARK', guide: 'GUIDANCE-MARK', skill: 'skillmark', pin: 'PIN-MARK' },
    ...{ room: 'ROOM-MARK', path: '/home/PATH-MARK', fact: 'FACT-MARK', thread: 'THREAD-MARK' },
  };

  function agent(m: typeof marks, isolated: boolean): RunAgentStepInput {
    return {
      ...{ taskId: `${m.agent}-task`, userId: m.user, agentId: m.agent, threadId: m.thread },
      ...{
        userText: 'hi',
        instructions: m.instr,
        modelClass: 'coordinator',
        definitionVersion: '9',
      },
      tools: sameTools,
      model: { provider: 'anthropic', id: 'm-1' },
      context: {
        turns: [{ role: 'user', text: m.room, createdAt: 'x' }],
        memoryItems: [{ kind: 'fact', content: m.fact, scope: 'user' }],
        self: { handle: m.handle, title: m.title },
        computerGuidance: true,
        computer: { isolated, sharedEnabled: !isolated },
        guidance: [{ key: 'computer_use', text: m.guide }],
        skills: [{ key: m.skill, name: m.skill, description: m.skill }],
        pinned: [{ title: m.pin, text: m.pin, tainted: false }],
        roomMembers: [{ handle: m.room, title: m.room, description: m.room, self: true }],
        threadGoal: m.thread,
        subAgent: { depth: 1, maxDepth: 2, tools: [], workspace: { path: m.path } },
      },
    };
  }

  const other = {
    ...{ user: 'user-two', agent: 'agent-two', handle: 'othername', title: 'OtherTitle' },
    ...{ instr: 'other instructions', guide: 'other guidance', skill: 'otherskill' },
    ...{ pin: 'other pin', room: 'other room', path: '/home/other', fact: 'other fact' },
    thread: 'other thread',
  };

  it('is byte-identical for two agents with the same tools and different everything else', () => {
    const a = buildGenerateRequest(agent(marks, false));
    const b = buildGenerateRequest(agent(other, true));
    expect(a.system).toBe(b.system);
    expect(a.context).not.toBe(b.context);
  });

  it('holds none of the agent, user, tenant or task values', () => {
    const { system } = buildGenerateRequest(agent(marks, false));
    for (const value of Object.values(marks)) expect(system).not.toContain(value);
    expect(system).not.toContain('Where your computer runs');
    expect(system).not.toContain('Your computer is shared');
    expect(system).not.toContain('/shared/agents/');
  });

  it('is the same function of the tools in every case, and never empty', () => {
    expect(sharedBaseBlock.length).toBe(1);
    for (const s of GOLDEN_SCENARIOS) {
      const { system } = render(s);
      expect(system).toBe(sharedBaseBlock(s.input.tools));
      expect(system).toMatch(/^<your_environment>\n[^]+\n<\/your_environment>$/);
    }
    expect(sharedBaseBlock([])).toContain('You have no tools.');
  });
});

describe('the base holds no data-framed block (P5)', () => {
  it('has no memory, room or thread text, teammates, pins, routines or notices', () => {
    for (const s of GOLDEN_SCENARIOS) {
      const { system } = render(s);
      for (const tag of ['<pinned_knowledge>', '<teammates>', '<routines>', '<room_members>']) {
        expect(system).not.toContain(tag);
      }
      for (const text of ['Known facts', 'likes tea', 'Ship the report', 'Write in plain words']) {
        expect(system).not.toContain(text);
      }
      expect(system).not.toContain('Summary');
    }
  });
});

describe('what changes which layer (P2, P7, P8)', () => {
  const scenario = named('computer-all-actions');
  const v1 = { ...scenario.input, instructions: 'Instructions version one.' };
  const v2 = { ...scenario.input, instructions: 'Instructions version two.' };

  it('changing only the instructions moves context and later layers, not tools or system (P2)', () => {
    const one = buildGenerateRequest(v1);
    const two = buildGenerateRequest(v2);
    expect(two.system).toBe(one.system);
    expect(two.tools).toEqual(one.tools);
    expect(two.context).not.toBe(one.context);
    const a = prefixLayers(one);
    const b = prefixLayers(two);
    expect(b.tools).toBe(a.tools);
    expect(b.system).toBe(a.system);
    expect(b.context).not.toBe(a.context);
    expect(firstChangedLayer(a, b)).toBe('context');
  });

  it('the new instructions are in context, the old ones are not, system is the same bytes (P8)', () => {
    const one = buildGenerateRequest(v1);
    const two = buildGenerateRequest(v2);
    expect(one.context).toContain('Instructions version one.');
    expect(two.context).toContain('Instructions version two.');
    expect(two.context).not.toContain('Instructions version one.');
    expect(two.system).toBe(one.system);
    expect(profileBlock(v2)).toBe(`You are @coord (Coordinator).\n\nInstructions version two.`);
  });

  it('a different tool set changes the system layer (P7)', () => {
    const fewer = { ...v1, tools: v1.tools.slice(0, -1) };
    const a = prefixLayers(buildGenerateRequest(v1));
    const b = prefixLayers(buildGenerateRequest(fewer));
    expect(b.system).not.toBe(a.system);
    expect(firstChangedLayer(a, b)).toBe('tools');
    const moreText = { ...v1, tools: [...v1.tools, tool('secrets', 'list')] };
    expect(buildGenerateRequest(moreText).system).not.toBe(buildGenerateRequest(v1).system);
  });

  it('a different user guidance or placement leaves system and moves context only', () => {
    const edited = {
      ...v1,
      context: { ...v1.context, guidance: [{ key: 'computer_use', text: 'Edited.' }] },
    };
    const moved = {
      ...v1,
      context: { ...v1.context, computer: { isolated: true, sharedEnabled: false } },
    };
    for (const input of [edited, moved]) {
      const a = buildGenerateRequest(v1);
      const b = buildGenerateRequest(input);
      expect(b.system).toBe(a.system);
      expect(b.context).not.toBe(a.context);
    }
  });
});

describe('the agent block (environmentBlock)', () => {
  it('is empty when the agent has no line of its own, never an empty wrapper', () => {
    const context = { turns: [], memoryItems: [] };
    expect(environmentBlock({ tools: [], context })).toBe('');
    expect(environmentBlock({ tools: [tool('secrets', 'list')], context })).toBe('');
  });

  it('holds only per-agent lines: placement, guidance, skills, spawn grants', () => {
    const block = environmentBlock({
      tools: named('skills-propose-spawn-delegate').input.tools,
      context: named('skills-propose-spawn-delegate').input.context,
      agentId: 'A1',
    });
    expect(block).toContain('Placement changes apply when the computer next wakes.');
    expect(block).toContain('Your skills:');
    expect(block).not.toContain('Tools you have:');
    expect(block).not.toContain('Installed commands:');
    expect(block).not.toContain('To choose: use');
  });
});

describe('determinism', () => {
  it('renders the same bytes twice from the same input', () => {
    for (const s of GOLDEN_SCENARIOS) {
      const a = render(s);
      const b = render(s);
      expect(b.system).toBe(a.system);
      expect(b.context).toBe(a.context);
    }
  });
});

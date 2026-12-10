import { AGENT_TOOL_ACTIONS_MAX } from '@magnet/api-contract';
import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { checkActionTotal, isRisky, parseSpec, validateSpec } from './validate.js';
import type { AgentSpec } from './validate.js';
import { specOfTotal } from '../test-support.js';

const base: AgentSpec = {
  name: 'a',
  instructions: 'do x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [{ tool_id: 't1', version: 1, actions: ['send'] }],
};

const unpinned: AgentSpec = { name: 'a', instructions: 'do x', tools: base.tools };

function codeOf(fn: () => unknown): Code | undefined {
  try {
    fn();
    return undefined;
  } catch (e) {
    return ConnectError.from(e).code;
  }
}

describe('validateSpec', () => {
  it('accepts a valid spec', () => {
    expect(validateSpec(base)).toEqual(base);
  });
  it('rejects missing fields, wrong types and unknown keys', () => {
    expect(codeOf(() => validateSpec({ name: 'a' }))).toBe(Code.InvalidArgument);
    expect(codeOf(() => validateSpec({ ...base, model: 'm' }))).toBe(Code.InvalidArgument);
    expect(codeOf(() => validateSpec({ ...base, extra: 1 }))).toBe(Code.InvalidArgument);
  });
  it('has no key that could set a gate switch', () => {
    for (const key of ['permissions', 'skip_all', 'skipAll', 'agent_override', 'agentOverride']) {
      expect(codeOf(() => validateSpec({ ...base, [key]: true }))).toBe(Code.InvalidArgument);
    }
  });
  it('rejects a tool with no actions or version 0', () => {
    const tools = [{ tool_id: 't1', version: 0, actions: [] }];
    expect(codeOf(() => validateSpec({ ...base, tools }))).toBe(Code.InvalidArgument);
  });
  it('rejects duplicate tool_id', () => {
    const tools = [base.tools[0], { tool_id: 't1', version: 2, actions: ['x'] }];
    expect(codeOf(() => validateSpec({ ...base, tools }))).toBe(Code.InvalidArgument);
  });
  it('accepts each supported provider and rejects an unknown one', () => {
    for (const provider of ['anthropic', 'openai', 'openrouter', 'gemini']) {
      const spec = validateSpec({ ...base, model: { provider, id: 'm' } });
      expect(spec.model?.provider).toBe(provider);
    }
    const bad = { ...base, model: { provider: 'acme', id: 'm' } };
    expect(codeOf(() => validateSpec(bad))).toBe(Code.InvalidArgument);
  });
  it('accepts a spec without model and rejects a half model object', () => {
    expect(validateSpec(unpinned).model).toBeUndefined();
    expect(codeOf(() => validateSpec({ ...base, model: { provider: 'openai' } }))).toBe(
      Code.InvalidArgument,
    );
    expect(codeOf(() => validateSpec({ ...base, model: { id: 'm' } }))).toBe(Code.InvalidArgument);
  });
  it('accepts a low, medium or high effort and rejects any other', () => {
    for (const effort of ['low', 'medium', 'high']) {
      expect(validateSpec({ ...base, effort }).effort).toBe(effort);
    }
    for (const effort of ['', 'max', 2]) {
      expect(codeOf(() => validateSpec({ ...base, effort }))).toBe(Code.InvalidArgument);
    }
  });
  it('rejects a name over 80 chars', () => {
    expect(codeOf(() => validateSpec({ ...base, name: 'n'.repeat(81) }))).toBe(
      Code.InvalidArgument,
    );
  });
  describe('triggers', () => {
    const withTriggers = (triggers: object): AgentSpec => ({ ...base, triggers }) as AgentSpec;
    const bad = (triggers: object): Code | undefined =>
      codeOf(() => validateSpec(withTriggers(triggers)));
    it('accepts string and object crons, with a timezone prefix', () => {
      const crons = ['0 9 * * *', { schedule: 'CRON_TZ=Europe/Paris 0 9 * * *', goal: 'g' }];
      expect(validateSpec(withTriggers({ crons })).triggers?.crons).toHaveLength(2);
    });
    it('rejects a bad cron expression', () => {
      expect(bad({ crons: ['nope'] })).toBe(Code.InvalidArgument);
      expect(bad({ crons: ['   '] })).toBe(Code.InvalidArgument);
      expect(bad({ crons: [{ schedule: 'CRON_TZ=UTC  ' }] })).toBe(Code.InvalidArgument);
    });
    it('rejects a bad timezone', () => {
      expect(bad({ crons: ['CRON_TZ=Mars/Base 0 9 * * *'] })).toBe(Code.InvalidArgument);
    });
    it('rejects an event filter without type', () => {
      expect(bad({ event_filters: [{ source: 's' }] })).toBe(Code.InvalidArgument);
    });
    it('rejects a nested match object', () => {
      expect(bad({ event_filters: [{ type: 't', match: { a: { b: 1 } } }] })).toBe(
        Code.InvalidArgument,
      );
    });
    it('accepts a valid event filter', () => {
      const f = { type: 't', source: 's', match: { a: 'x', n: 1, ok: true }, goal: 'g' };
      expect(bad({ event_filters: [f] })).toBeUndefined();
    });
  });
  describe('collaboration', () => {
    const ULID_A = '01HZX3K9N2Q5R7T8V0W1Y2Z3A4';
    const ULID_B = '01HZX3K9N2Q5R7T8V0W1Y2Z3A5';
    const withTargets = (ids: unknown) => ({ ...base, collaboration: { can_delegate_to: ids } });
    it('accepts up to 8 unique ulids and an absent field', () => {
      expect(validateSpec(withTargets([ULID_A, ULID_B])).collaboration?.can_delegate_to).toEqual([
        ULID_A,
        ULID_B,
      ]);
      expect(validateSpec({ ...base, collaboration: {} })).toBeDefined();
    });
    it('rejects duplicates, more than 8, non-ulids and unknown keys', () => {
      const nine = Array.from({ length: 9 }, (_, i) => `01HZX3K9N2Q5R7T8V0W1Y2Z3A${i}`);
      for (const bad of [withTargets([ULID_A, ULID_A]), withTargets(nine), withTargets(['nope'])]) {
        expect(codeOf(() => validateSpec(bad))).toBe(Code.InvalidArgument);
      }
      const extra = { ...base, collaboration: { can_delegate_to: [], other: 1 } };
      expect(codeOf(() => validateSpec(extra))).toBe(Code.InvalidArgument);
    });
  });
  describe('setup', () => {
    const setup = {
      key: 'research',
      sub_agents: false,
      added: [{ tool_id: 't1', actions: ['send'] }],
    };
    it('accepts a valid setup', () => {
      expect(validateSpec({ ...base, setup }).setup).toEqual(setup);
    });
    it('rejects an unknown field, a bad key and an empty actions list', () => {
      const bad = [
        { ...setup, extra: 1 },
        { ...setup, key: 'Bad Key' },
        { ...setup, added: [{ tool_id: 't1', actions: [] }] },
      ];
      for (const s of bad) {
        expect(codeOf(() => validateSpec({ ...base, setup: s }))).toBe(Code.InvalidArgument);
      }
    });
  });
  it('rejects malformed JSON bytes', () => {
    expect(codeOf(() => parseSpec(new TextEncoder().encode('{nope')))).toBe(Code.InvalidArgument);
  });
});

describe('isRisky', () => {
  const tool = (version: number, actions: string[]) => [{ tool_id: 't1', version, actions }];
  it('first version is not risky', () => {
    expect(isRisky(undefined, base)).toBe(false);
  });
  it('instruction, description or name only change is not risky', () => {
    expect(isRisky(base, { ...base, instructions: 'other', description: 'd', name: 'b' })).toBe(
      false,
    );
  });
  it('a can_delegate_to change is not risky', () => {
    const next = { ...base, collaboration: { can_delegate_to: ['01HZX3K9N2Q5R7T8V0W1Y2Z3A4'] } };
    expect(isRisky(base, next)).toBe(false);
  });
  it('tool change is risky', () => {
    expect(isRisky(base, { ...base, tools: [] })).toBe(true);
  });
  it('tool version change is risky', () => {
    expect(isRisky(base, { ...base, tools: tool(2, ['send']) })).toBe(true);
  });
  it('action change is risky', () => {
    expect(isRisky(base, { ...base, tools: tool(1, ['send', 'delete']) })).toBe(true);
  });
  it('pin to unpin and unpin to pin are risky; unpinned to unpinned is not', () => {
    expect(isRisky(base, unpinned)).toBe(true);
    expect(isRisky(unpinned, base)).toBe(true);
    expect(isRisky(unpinned, unpinned)).toBe(false);
  });
  it('an effort change is not risky', () => {
    expect(isRisky(base, { ...base, effort: 'high' })).toBe(false);
  });
  it('model change is risky', () => {
    expect(isRisky(base, { ...base, model: { provider: 'anthropic', id: 'm2' } })).toBe(true);
  });
});

describe('checkActionTotal', () => {
  const max = AGENT_TOOL_ACTIONS_MAX;
  const check = (next: number, prev?: number): Code | undefined =>
    codeOf(() =>
      checkActionTotal(
        specOfTotal(next).tools,
        prev === undefined ? undefined : specOfTotal(prev).tools,
      ),
    );

  it('accepts a total at the limit and refuses one over it without previous tools', () => {
    expect(check(max)).toBeUndefined();
    expect(check(max + 1)).toBe(Code.InvalidArgument);
  });
  it('refuses an over-limit total only when it raises the previous one', () => {
    expect(check(max + 1, max)).toBe(Code.InvalidArgument);
    expect(check(max + 6, max + 5)).toBe(Code.InvalidArgument);
    expect(check(max + 5, max + 5)).toBeUndefined();
    expect(check(max + 2, max + 5)).toBeUndefined();
  });
  it('does not make validateSpec or parseSpec refuse an over-limit spec', () => {
    const spec = specOfTotal(max + 1);
    expect(parseSpec(new TextEncoder().encode(JSON.stringify(spec)))).toEqual(spec);
  });
});

import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { validateSpec } from './spec/validate.js';
import { DEFAULT_INSTRUCTIONS, buildSeedSpec, parseSeedArgs } from './seed-agent.js';

describe('parseSeedArgs', () => {
  it('parses with default instructions', () => {
    expect(parseSeedArgs(['--username', 'jane', '--suffix', 'main'])).toEqual({
      username: 'jane',
      suffix: 'main',
      instructions: DEFAULT_INSTRUCTIONS,
      model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
    });
  });
  it('splits --model on the first colon', () => {
    const a = parseSeedArgs(['--username', 'j', '--suffix', 's', '--model', 'openrouter:a/b:c']);
    expect(a.model).toEqual({ provider: 'openrouter', id: 'a/b:c' });
    expect(() => parseSeedArgs(['--username', 'j', '--suffix', 's', '--model', 'x'])).toThrow(
      /model/,
    );
  });
  it('builds a spec that passes validateSpec', () => {
    const args = parseSeedArgs(['--username', 'j', '--suffix', 's']);
    const spec = buildSeedSpec('j-s', args);
    expect(validateSpec(spec)).toEqual(spec);
    expect(spec.model).toEqual(args.model);
    expect(() => buildSeedSpec('j-s', { ...args, model: { provider: 'acme', id: 'm' } })).toThrow();
  });
  it('seeds the default first-party tools', () => {
    const spec = buildSeedSpec('j-s', parseSeedArgs(['--username', 'j', '--suffix', 's']));
    expect(spec.tools).toEqual(DEFAULT_AGENT_TOOLS);
    expect((spec.tools ?? []).map((t) => t.tool_id)).toEqual(
      expect.arrayContaining(['web_fetch', 'web_search', 'files']),
    );
  });
  it('accepts custom instructions', () => {
    const a = parseSeedArgs(['--username', 'j', '--suffix', 's', '--instructions', 'hi']);
    expect(a.instructions).toBe('hi');
  });
  it('rejects missing username or suffix', () => {
    expect(() => parseSeedArgs(['--suffix', 's'])).toThrow(/username/);
    expect(() => parseSeedArgs(['--username', 'j'])).toThrow(/suffix/);
  });
  it('rejects bad suffix chars and unknown flags', () => {
    expect(() => parseSeedArgs(['--username', 'j', '--suffix', 'Bad_1'])).toThrow(/suffix/);
    expect(() => parseSeedArgs(['--username', 'j', '--bogus', 'x'])).toThrow(/invalid/);
    expect(() => parseSeedArgs(['--username'])).toThrow(/invalid/);
  });
});

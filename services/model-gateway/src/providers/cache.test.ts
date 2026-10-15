import { describe, expect, it } from 'vitest';
import { PREFIX_HASH_LENGTH, canonicalTools, prefixHash } from './cache.js';
import type { NeutralTool } from './types.js';

const toolA: NeutralTool = {
  name: 'a',
  description: 'd',
  input_schema: { type: 'object', properties: { y: { type: 'string' }, x: { enum: ['b', 'a'] } } },
};
const toolB: NeutralTool = { name: 'b', description: 'e', input_schema: { type: 'object' } };
const toolAReordered: NeutralTool = {
  name: 'a',
  description: 'd',
  input_schema: { properties: { x: { enum: ['b', 'a'] }, y: { type: 'string' } }, type: 'object' },
};

describe('canonicalTools', () => {
  it('sorts by name and deep-sorts keys but keeps array order', () => {
    const out = canonicalTools([toolB, toolA]);
    expect(out.map((t) => t.name)).toEqual(['a', 'b']);
    expect(JSON.stringify(out[0])).toBe(JSON.stringify(canonicalTools([toolAReordered])[0]));
    expect(JSON.stringify(out[0]?.input_schema)).toContain('["b","a"]');
  });
});

describe('prefixHash', () => {
  it('is stable across reordered tools and schema keys', () => {
    const h1 = prefixHash('anthropic', 'm', 's', [toolA, toolB]);
    const h2 = prefixHash('anthropic', 'm', 's', [toolB, toolAReordered]);
    expect(h1).toBe(h2);
    expect(h1).toMatch(new RegExp(`^[0-9a-f]{${PREFIX_HASH_LENGTH}}$`));
  });

  it('changes with instructions, tools, model or provider', () => {
    const base = prefixHash('anthropic', 'm', 's', [toolA]);
    expect(prefixHash('anthropic', 'm', 's2', [toolA])).not.toBe(base);
    expect(prefixHash('anthropic', 'm', 's', [toolA, toolB])).not.toBe(base);
    expect(prefixHash('anthropic', 'm2', 's', [toolA])).not.toBe(base);
    expect(prefixHash('openai', 'm', 's', [toolA])).not.toBe(base);
  });
});

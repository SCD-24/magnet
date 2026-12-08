import { describe, expect, it } from 'vitest';
import { defaultRegistry, SECRETS_TOOL_ID } from './registry.js';

const BASE = { HTTP_TOOL_IDS: ['http'] };

describe('defaultRegistry', () => {
  it('always serves secrets (send), with no configuration', () => {
    expect(SECRETS_TOOL_ID).toBe('secrets');
    expect(defaultRegistry({ ...BASE, HTTP_TOOL_IDS: [] }).has('secrets')).toBe(true);
  });

  it('gives secrets its own connector, not the generic HTTP one', () => {
    const registry = defaultRegistry(BASE);
    expect(registry.get('secrets')).toBeDefined();
    expect(registry.get('secrets')).not.toBe(registry.get('http'));
  });
});

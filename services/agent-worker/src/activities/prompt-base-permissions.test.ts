import { describe, expect, it } from 'vitest';
import { sharedBaseBlock } from './prompt-base.js';
import { tool } from './prompt-golden-fixture.js';
import { buildGenerateRequest } from './step-request.js';
import { input as baseInput } from './step-input-fixture.js';

/**
 * #16 QA P3: tools stay scoped per agent. The shared base only ever names the tools the agent is
 * offered, and the request's tool array is exactly the offered tools.
 */
describe('the shared base and tool permissions', () => {
  const search = tool('web_search', 'search');
  const files = tool('files', 'read');

  it('lists an offered web tool, and says an unoffered one is not available', () => {
    const withWeb = sharedBaseBlock([files, search]);
    const without = sharedBaseBlock([files]);
    expect(withWeb).toContain('- web_search: search');
    expect(withWeb).not.toMatch(/Not available:.*web_search/);
    expect(without).not.toContain('- web_search');
    expect(without).toMatch(/Not available:.*web_search/);
  });

  it('never names a granted tool as missing, and never lists a missing one as held', () => {
    const base = sharedBaseBlock([files]);
    const held = base.split('\n').filter((l) => l.startsWith('- '));
    expect(held).toEqual(['- files: read']);
    expect(base).not.toMatch(/Not available:.*\bfiles\b/);
  });

  it('sends exactly the offered tools in the request, in order, whatever the base says', () => {
    const input = { ...baseInput, tools: [files, search] };
    const names = buildGenerateRequest(input).tools.map((t) => t.name);
    expect(names).toEqual(input.tools.map((t) => t.modelName));
    const none = buildGenerateRequest({ ...input, tools: [] });
    expect(none.tools).toEqual([]);
    expect(none.system).toContain('You have no tools.');
  });
});

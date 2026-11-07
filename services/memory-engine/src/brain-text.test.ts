import { describe, expect, it } from 'vitest';
import { keyAt } from './brain/keys.js';
import type { CallShape } from './brain/keys.js';
import { lessonText } from './brain-text.js';
import type { LessonTextInput } from './brain-text.js';

const CLONE: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const base: LessonTextInput = {
  ...{ tool: 'shell', program: 'git', subcommand: 'clone', shapeKey: keyAt(CLONE, 'shape')! },
  ...{ errorClass: 'exit:128', kind: 'fix', fix: {} },
};

describe('lessonText', () => {
  it.each([
    [
      'a fix adding and removing names',
      { kind: 'fix', fix: { added: ['c', 'depth'], removed: ['quiet'] } },
      'When git clone (url) fails with exit:128, add c, depth and remove quiet.',
    ],
    [
      'a fix changing the subcommand',
      { kind: 'fix', fix: { subcommand: 'fetch' } },
      'When git clone (url) fails with exit:128, use the subcommand fetch.',
    ],
    [
      'an order',
      { kind: 'order', fix: { first: { tool: 'shell', program: 'ssh-add', names: ['key'] } } },
      'When git clone (url) fails with exit:128, run ssh-add (key) first, then retry.',
    ],
    [
      'a substitute',
      { kind: 'substitute', fix: { substitute: { tool: 'shell', program: 'gh', names: [] } } },
      'When git clone (url) fails with exit:128, use gh instead.',
    ],
    [
      'a dead end',
      { kind: 'dead_end', fix: {} },
      'When git clone (url) fails with exit:128, earlier tasks did not recover from it; try a different approach.',
    ],
    [
      'a cheaper variant without an error class',
      { kind: 'cheaper', errorClass: null, fix: { variant: ['depth', 'url'] } },
      'git clone (url) has a far cheaper variant: use depth, url.',
    ],
  ] as const)('words %s', (_name, change, text) => {
    expect(lessonText({ ...base, ...change } as LessonTextInput)).toBe(text);
  });

  it('names the tool when the call has no program and no names', () => {
    const shape: CallShape = { tool: 'browser', names: [] };
    const input: LessonTextInput = {
      ...{ tool: 'browser', shapeKey: keyAt(shape, 'shape')!, errorClass: null },
      ...{ kind: 'dead_end', fix: {} },
    };
    expect(lessonText(input)).toBe(
      'When browser fails, earlier tasks did not recover from it; try a different approach.',
    );
  });
});

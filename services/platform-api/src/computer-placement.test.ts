import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = __dirname;
const sources = readdirSync(DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => ({ f, text: readFileSync(join(DIR, f), 'utf8') }));

describe('platform-api does not own computer placement (issue #224)', () => {
  it('has no vmKindFor and never sends a VM kind', () => {
    for (const { f, text } of sources) {
      expect(text, f).not.toMatch(/vmKindFor|lifecycleIds|readComputerSettings/);
    }
  });

  it('runs no SQL against computer.agent_settings', () => {
    for (const { f, text } of sources) {
      expect(text, f).not.toMatch(/computer\.agent_settings/);
    }
  });
});

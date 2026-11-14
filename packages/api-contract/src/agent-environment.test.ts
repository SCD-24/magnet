import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VM_BASE_COMMANDS, VM_FACTS, VM_NOT_INSTALLED } from './agent-environment.js';

const FIXTURE = new URL('../fixtures/vm-base-commands.json', import.meta.url);
/** Longest allowed fact, so the generated guidance stays short. */
const MAX_FACT_LENGTH = 200;

describe('agent environment facts', () => {
  it('matches the JSON fixture the Rust image tests read', () => {
    const fixture: unknown = JSON.parse(readFileSync(fileURLToPath(FIXTURE), 'utf8'));
    expect(VM_BASE_COMMANDS).toEqual(fixture);
  });

  it('lists each command once and never lists a not-installed name as present', () => {
    const names = VM_BASE_COMMANDS.map((c) => c.command);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => VM_NOT_INSTALLED.includes(n))).toEqual([]);
  });

  it('keeps every fact short and states the display, persistence and privilege rules', () => {
    for (const fact of VM_FACTS) expect(fact.length).toBeLessThanOrEqual(MAX_FACT_LENGTH);
    const text = VM_FACTS.join('\n');
    for (const needle of [
      'DISPLAY',
      '/home',
      'sudo',
      'install_packages',
      'display:true',
      'desktop:true',
      'wake_when',
    ]) {
      expect(text).toContain(needle);
    }
  });
});

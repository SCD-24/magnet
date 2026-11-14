import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ROOT_FACTS, VM_BASE_COMMANDS, VM_FACTS, VM_NOT_INSTALLED } from './agent-environment.js';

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
    for (const fact of [...VM_FACTS, ...ROOT_FACTS]) {
      expect(fact.length).toBeLessThanOrEqual(MAX_FACT_LENGTH);
    }
    const text = VM_FACTS.join('\n');
    for (const needle of [
      'DISPLAY',
      'home folder (~)',
      'sudo',
      'install_packages',
      'dpkg -s',
      'display:true',
      'desktop:true',
    ]) {
      expect(text).toContain(needle);
    }
    expect(text).not.toContain('/home ');
    // The agent worker's WAKE_WHEN_RULE says how to wait; a VM fact would repeat it.
    expect(text).not.toContain('wake_when');
  });

  it('states for a root-enabled agent that exec has no root and exec_root asks unless skipped', () => {
    const text = ROOT_FACTS.join('\n');
    for (const needle of [
      'no sudo',
      'exec_root',
      'asks the user each time unless they skip approvals',
      'apt mirrors only',
    ]) {
      expect(text).toContain(needle);
    }
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
// agent-wake.ts is the one waker; routing.ts defines createTaskFromSeed (and uses it for users).
// keep-awake-check-subscriber.ts: system-started check-in, not an agent wake.
// wake-fired-subscriber.ts: system-started task when an agent's own wake_when fires.
// programs-restored-subscriber.ts: system-started continuation after a VM restart replays programs.
const ALLOWED = new Set([
  'agent-wake.ts',
  'routing.ts',
  'keep-awake-check-subscriber.ts',
  'wake-fired-subscriber.ts',
  'programs-restored-subscriber.ts',
]);
const FORBIDDEN = [/createTaskFromSeed/, /requestedBy:\s*`agent:/];

/** Source files (not tests) under dir, relative to the src root. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sources(full);
    const isSource = e.name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(e.name);
    return isSource ? [path.relative(SRC, full)] : [];
  });
}

/** The files, other than the allowed ones, whose content matches a forbidden pattern. */
function offenders(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([file]) => !ALLOWED.has(path.basename(file)))
    .filter(([, text]) => FORBIDDEN.some((re) => re.test(text)))
    .map(([file]) => file);
}

describe('agent wake enforcement', () => {
  it('only agent-wake.ts wakes an agent (no other module creates an agent-requested task)', () => {
    const files = Object.fromEntries(
      sources(SRC).map((f) => [f, readFileSync(path.join(SRC, f), 'utf8')]),
    );
    expect(Object.keys(files).length).toBeGreaterThan(20);
    expect(offenders(files)).toEqual([]);
  });

  it('the scan catches a bad sample', () => {
    const bad = {
      'sneaky.ts': 'await createTaskFromSeed(deps, seed);',
      'sneakier.ts': 'const s = { requestedBy: `agent:${id}` };',
      'agent-wake.ts': 'createTaskFromSeed(deps, { requestedBy: `agent:${id}` });',
      'fine.ts': "const s = { requestedBy: 'user' };",
    };
    expect(offenders(bad)).toEqual(['sneaky.ts', 'sneakier.ts']);
  });
});

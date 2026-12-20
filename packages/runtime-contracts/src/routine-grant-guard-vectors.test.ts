import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  routineGrantCovers,
  routineGrantSchema,
  routineSpecHash,
  type RoutineGrantCall,
  type RoutineSpec,
} from './routine-grant.js';

interface Case {
  name: string;
  routine: RoutineSpec;
  grant: Record<string, unknown>;
  action: string;
  arguments: Record<string, unknown>;
  now: number;
  expected: string | null;
}
interface Vectors {
  spec_hash_vectors: { routine: RoutineSpec; hash: string }[];
  cases: Case[];
}

const FILE = new URL(
  '../../../services/policy-guard/testdata/routine-grant-vectors.json',
  import.meta.url,
);
const vectors = JSON.parse(readFileSync(FILE, 'utf8')) as Vectors;
const ROUTINE_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

function callOf(c: Case, specHash: string): RoutineGrantCall {
  const a = c.arguments;
  const str = (k: string): string | undefined =>
    typeof a[k] === 'string' ? (a[k] as string) : undefined;
  const num = (k: string): number | undefined =>
    typeof a[k] === 'number' ? (a[k] as number) : undefined;
  return {
    routineId: ROUTINE_ID,
    specHash,
    action: c.action,
    command: str('command') ?? '',
    display: a['display'] === true,
    desktop: a['desktop'] === true,
    cwd: str('cwd'),
    net: str('net'),
    safe: typeof a['safe'] === 'boolean' ? a['safe'] : undefined,
    withSecret: str('with_secret'),
    timeoutS: num('timeout_s'),
    minutes: num('minutes'),
    keepAwakeMinutes: num('keep_awake_minutes'),
  };
}

describe('the routine grant vectors the Guard stage shares', () => {
  it('pins routineSpecHash to the hashes the Guard computes', async () => {
    for (const v of vectors.spec_hash_vectors) {
      expect(await routineSpecHash(v.routine)).toBe(v.hash);
    }
  });

  it('gives every case the answer the Guard gives', async () => {
    expect(vectors.cases.length).toBeGreaterThanOrEqual(30);
    for (const c of vectors.cases) {
      const spec = await routineSpecHash(c.routine);
      const hash = typeof c.grant['spec_hash'] === 'string' ? c.grant['spec_hash'] : spec;
      const grant = routineGrantSchema.parse({
        ...c.grant,
        routine_id: ROUTINE_ID,
        spec_hash: hash,
      });
      const verdict = routineGrantCovers(grant, callOf(c, spec), c.now);
      expect(verdict.ok ? null : verdict.reason, c.name).toBe(c.expected);
    }
  });
});

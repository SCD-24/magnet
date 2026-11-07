import { describe, expect, it } from 'vitest';
import { baseRates } from './base-rates.js';
import type { OutcomeRecord } from './base-rates.js';
import { extractCandidates, identityOf } from './candidates.js';
import type { TaskOutcome } from './candidates.js';
import { keyAt } from './keys.js';
import type { CallShape } from './keys.js';

// Fixtures follow the tool.outcome payload (0113, runtime-contracts tool-outcome.ts) as the VM
// route records it: tool 'computer@1:exec', program/subcommand/names from the shape parser,
// errorClass 'ok' on success and 'exit:N' or 'blocked' on failure, taint labels at that moment.
const TOOL = 'computer@1:exec';
const NOW = new Date('2026-11-07T12:00:00Z');
const HOUR = 3_600_000;

const ulidOf = (n: number): string => `01JD${String(n).padStart(22, '0')}`;
const sh = (program: string, subcommand?: string, names: string[] = []): CallShape =>
  subcommand === undefined
    ? { tool: TOOL, program, names }
    : { tool: TOOL, program, subcommand, names };

const gitClone = sh('git', 'clone');
const gitCloneProxy = sh('git', 'clone', ['-c', 'http.proxy']);
const aptInstall = sh('apt-get', 'install', ['-y']);
const aptUpdate = sh('apt-get', 'update');
const curlGet = sh('curl', undefined, ['-o']);
const wgetGet = sh('wget', undefined, ['-O']);
const npmPublish = sh('npm', 'publish');
const grepSearch = sh('grep', undefined, ['-r']);
const gitLog = sh('git', 'log');
const gitLogOneline = sh('git', 'log', ['--oneline']);

let seq = 0;
type Step = [CallShape, 'ok' | 'error' | 'blocked', string?];

/** One task's outcomes, one hour apart, with fresh ids, as the event log would hold them. */
function task(taskN: number, steps: Step[], taint: string[] = [], start = NOW): TaskOutcome[] {
  return steps.map(([callShape, status, errorClass], i) => {
    seq += 1;
    const occurredAt = new Date(start.getTime() + i * HOUR);
    const durationMs = 1_000 + seq * 7;
    const resultBytes = 200 + seq * 13;
    const ec = errorClass ?? (status === 'ok' ? 'ok' : status === 'blocked' ? 'blocked' : 'exit:1');
    return {
      eventId: ulidOf(seq),
      taskId: ulidOf(9_000 + taskN),
      callShape,
      status,
      errorClass: ec,
      taint,
      occurredAt,
      durationMs,
      resultBytes,
    };
  });
}

function routine(callShape: CallShape, ok: number, bad = 0, durationMs = 1_000): OutcomeRecord[] {
  const occurredAt = new Date(NOW.getTime() - 24 * HOUR);
  const rec = (status: 'ok' | 'error') => ({ callShape, status, occurredAt, durationMs });
  return [
    ...Array.from({ length: ok }, () => rec('ok')),
    ...Array.from({ length: bad }, () => rec('error')),
  ];
}

const history = baseRates(
  [
    ...routine(gitClone, 10),
    ...routine(aptInstall, 10),
    ...routine(curlGet, 10),
    ...routine(npmPublish, 10),
    ...routine(grepSearch, 2, 8),
    ...routine(gitLog, 20, 0, 3_000),
    ...routine(gitLogOneline, 5, 0, 500),
  ],
  NOW,
);

const keyOf = (s: CallShape): string => keyAt(s, 'shape')!;

describe('extractCandidates', () => {
  it('a failure fixed by a changed shape of the same program is a fix', () => {
    const out = extractCandidates(
      task(1, [
        [gitClone, 'error', 'exit:128'],
        [gitCloneProxy, 'ok'],
      ]),
      history,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: 'fix',
      tool: TOOL,
      program: 'git',
      subcommand: 'clone',
      shapeKey: keyOf(gitClone),
      errorClass: 'exit:128',
      fix: { added: ['-c', 'http.proxy'], removed: [] },
    });
  });

  it('a fix that changes the subcommand records the new one', () => {
    const out = extractCandidates(
      task(2, [
        [gitClone, 'error', 'exit:128'],
        [sh('git', 'fetch'), 'ok'],
      ]),
      history,
    );
    expect(out[0]?.fix).toEqual({ added: [], removed: [], subcommand: 'fetch' });
  });

  it('the same call working after another call ran first is an order', () => {
    const run = task(3, [
      [aptInstall, 'error', 'exit:100'],
      [aptUpdate, 'ok'],
      [aptInstall, 'ok'],
    ]);
    const out = extractCandidates(run, history);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: 'order',
      shapeKey: keyOf(aptInstall),
      errorClass: 'exit:100',
      fix: { first: { tool: TOOL, program: 'apt-get', subcommand: 'update', names: [] } },
    });
    expect(out[0]?.evidence.eventId).toBe(run[2]?.eventId);
  });

  it('a plain retry that worked teaches nothing', () => {
    expect(
      extractCandidates(
        task(4, [
          [gitClone, 'error'],
          [gitClone, 'ok'],
        ]),
        history,
      ),
    ).toEqual([]);
  });

  it('a different program working in its place is a substitute', () => {
    const out = extractCandidates(
      task(5, [
        [curlGet, 'error', 'exit:6'],
        [wgetGet, 'ok'],
      ]),
      history,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: 'substitute',
      program: 'curl',
      errorClass: 'exit:6',
      fix: { substitute: { tool: TOOL, program: 'wget', names: ['-O'] } },
    });
  });

  it('a surprising failure with no recovery is a dead end', () => {
    const run = task(6, [
      [npmPublish, 'error', 'exit:1'],
      [npmPublish, 'error', 'exit:1'],
    ]);
    const out = extractCandidates(run, history);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: 'dead_end',
      shapeKey: keyOf(npmPublish),
      errorClass: 'exit:1',
      fix: {},
    });
    expect(out[0]?.evidence.eventId).toBe(run[0]?.eventId);
  });

  it('a routine failure is not a surprise and teaches nothing', () => {
    expect(extractCandidates(task(7, [[grepSearch, 'error']]), history)).toEqual([]);
  });

  it('a Guard block can be a dead end, but a success after it is never a lesson', () => {
    const blocked = extractCandidates(task(8, [[gitClone, 'blocked']]), history);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ kind: 'dead_end', errorClass: 'blocked' });
    expect(
      extractCandidates(
        task(9, [
          [gitClone, 'blocked'],
          [gitCloneProxy, 'ok'],
        ]),
        history,
      ),
    ).toEqual([]);
  });

  it('a variant far cheaper than the usual call is a cheaper candidate keyed by the usual call', () => {
    const out = extractCandidates(
      task(10, [
        [gitLogOneline, 'ok'],
        [gitClone, 'ok'],
      ]),
      history,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: 'cheaper',
      shapeKey: keyOf(gitLog),
      errorClass: null,
      fix: { variant: ['--oneline'] },
    });
  });

  it('a variant is not cheaper without enough runs of it', () => {
    const thin = baseRates(
      [...routine(gitLog, 20, 0, 3_000), ...routine(gitLogOneline, 4, 0, 500)],
      NOW,
    );
    expect(extractCandidates(task(11, [[gitLogOneline, 'ok']]), thin)).toEqual([]);
  });

  it('the safety screen drops a fix that weakens a check', () => {
    const insecure = sh('git', 'clone', ['-c', 'http.sslVerify']);
    expect(
      extractCandidates(
        task(12, [
          [gitClone, 'error'],
          [insecure, 'ok'],
        ]),
        history,
      ),
    ).toEqual([]);
  });

  it('evidence is clean only when the outcomes it rests on carry no taint', () => {
    const steps: Step[] = [
      [gitClone, 'error'],
      [gitCloneProxy, 'ok'],
    ];
    expect(extractCandidates(task(13, steps), history)[0]?.evidence.clean).toBe(true);
    expect(extractCandidates(task(14, steps, ['web']), history)[0]?.evidence.clean).toBe(false);
  });

  it('groups outcomes by task and orders each task by time', () => {
    const a = task(15, [
      [gitClone, 'error'],
      [gitCloneProxy, 'ok'],
    ]);
    const b = task(16, [[npmPublish, 'error']]);
    const out = extractCandidates([a[1]!, b[0]!, a[0]!], history);
    expect(out.map((c) => [c.kind, c.evidence.taskId])).toEqual([
      ['fix', ulidOf(9_015)],
      ['dead_end', ulidOf(9_016)],
    ]);
  });
});

describe('identityOf', () => {
  it('two runs that differ only in values (ids, times, sizes, durations) are one lesson', () => {
    const steps: Step[] = [
      [gitClone, 'error', 'exit:128'],
      [gitCloneProxy, 'ok'],
    ];
    const [a] = extractCandidates(task(20, steps), history);
    const [b] = extractCandidates(
      task(21, steps, [], new Date(NOW.getTime() + 48 * HOUR)),
      history,
    );
    expect(a?.evidence.taskId).not.toBe(b?.evidence.taskId);
    expect(identityOf(a!)).toBe(identityOf(b!));
  });

  it('runs that differ in shape are two lessons', () => {
    const [a] = extractCandidates(
      task(22, [
        [gitClone, 'error'],
        [gitCloneProxy, 'ok'],
      ]),
      history,
    );
    const [b] = extractCandidates(
      task(23, [
        [gitClone, 'error'],
        [sh('git', 'clone', ['--depth']), 'ok'],
      ]),
      history,
    );
    expect(identityOf(a!)).not.toBe(identityOf(b!));
  });

  it('does not depend on the key order of the fix', () => {
    const base = { shapeKey: keyOf(gitClone), errorClass: 'exit:128', kind: 'fix' as const };
    const one = identityOf({ ...base, fix: { added: ['-c'], removed: [] } });
    const two = identityOf({ ...base, fix: { removed: [], added: ['-c'] } });
    expect(one).toBe(two);
  });
});

import { describe, expect, it } from 'vitest';
import type { RepoFacts } from './plan-run-client.js';
import { changeFacts, cleanEntry, gateFacts, secretFacts } from './plan-run-gate-facts.js';

const machine = (data: unknown, exit = 0) => `${JSON.stringify({ head: ['h'], data, exit })}\n`;
const changes = (extra: Record<string, unknown> = {}) =>
  machine({
    ...{ changed: [], truncated: false, checkFiles: [], skipMarkers: [] },
    ...{ depsHash: 'a'.repeat(64), listsVersion: 1, ...extra },
  });
const CUT = { check_files: [], skip_markers: [], changes_truncated: true };

describe('changeFacts', () => {
  it('passes the check files and skip markers of a complete change list', () => {
    const json = changes({ checkFiles: ['ci/test.sh'], skipMarkers: ['src/a.test.ts:3'] });
    expect(changeFacts(json, 0)).toEqual({
      ...{ check_files: ['ci/test.sh'], skip_markers: ['src/a.test.ts:3'] },
      changes_truncated: false,
    });
  });

  it.each([
    ['an empty document', '', 0],
    ['a document that does not parse', '{"data":', 0],
    ['a document that is not an object', '[1]', 0],
    ['a VM exit other than 0', changes(), 1],
    ['a VM exit of -1', changes(), -1],
    [
      'a document exit other than 0',
      machine({ truncated: false, checkFiles: [], skipMarkers: [] }, 2),
      0,
    ],
    [
      'a document without exit',
      JSON.stringify({ data: { truncated: false, checkFiles: [], skipMarkers: [] } }),
      0,
    ],
    ['a check file that is not a string', changes({ checkFiles: ['a', 7] }), 0],
    ['skip markers that are not a list', changes({ skipMarkers: 'a:1' }), 0],
    ['no truncated flag', changes({ truncated: 'no' }), 0],
    ['data that is a list', machine([]), 0],
  ])('gives no lists and a cut change list for %s', (_name, json, exit) => {
    expect(changeFacts(json, exit)).toEqual(CUT);
  });

  it('keeps the lists of a change list the tool cut, and marks it cut', () => {
    const json = changes({ truncated: true, checkFiles: ['Makefile'] });
    expect(changeFacts(json, 0)).toEqual({
      ...{ check_files: ['Makefile'], skip_markers: [], changes_truncated: true },
    });
  });

  it('marks the change list cut when the skip markers reach the cap of the tool', () => {
    const marks = Array.from({ length: 200 }, (_, i) => `a.test.ts:${i}`);
    expect(changeFacts(changes({ skipMarkers: marks }), 0).changes_truncated).toBe(true);
    expect(changeFacts(changes({ skipMarkers: marks.slice(1) }), 0).changes_truncated).toBe(false);
  });

  it('cuts each list to 50 entries of 300 characters, and drops no entry to an empty one', () => {
    const files = Array.from({ length: 60 }, (_, i) => `${'d/'.repeat(200)}${i}`);
    const out = changeFacts(changes({ checkFiles: [...files, ''] }), 0);
    expect(out.check_files).toHaveLength(50);
    expect(out.check_files.every((f) => f.length === 300)).toBe(true);
    expect(changeFacts(changes({ checkFiles: ['\u0007'] }), 0).check_files).toEqual(['']);
  });
});

describe('cleanEntry', () => {
  it('removes control characters, NUL, line separators and lone surrogates', () => {
    expect(cleanEntry('a\n\r\tb\u001b[31m\0c\u0085\u2028d\ud800e')).toBe('ab[31mcd\ufffde');
  });

  it('never cuts a surrogate pair in half', () => {
    expect(cleanEntry(`${'x'.repeat(299)}😀`)).toBe('x'.repeat(299));
  });
});

describe('secretFacts', () => {
  const findings = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ path: `f${i}`, line: i, rule: 'key' }));

  it.each([
    ['exit 0 with no finding', machine({ findings: [] }, 0), 0, { clean: true, count: 0 }],
    ['exit 1 with findings', machine({ findings: findings(2) }, 1), 1, { clean: false, count: 2 }],
    ['exit 0 with findings', machine({ findings: findings(1) }, 0), 0, { clean: false, count: 1 }],
    ['exit 2 (usage or refused)', machine({ findings: [] }, 2), 2, { clean: false, count: 0 }],
    ['exit 3 (missing)', machine({ findings: [] }, 3), 3, { clean: false, count: 0 }],
    ['an empty document with exit -1', '', -1, { clean: false, count: 0 }],
    ['a missing document with exit 0', '', 0, { clean: false, count: 0 }],
    [
      'a VM exit 0 over a document exit 1',
      machine({ findings: [] }, 1),
      0,
      { clean: false, count: 0 },
    ],
    ['findings that are not a list', machine({ findings: {} }, 0), 0, { clean: false, count: 0 }],
    ['no data', JSON.stringify({ exit: 0 }), 0, { clean: false, count: 0 }],
  ])('%s', (_name, json, exit, want) => {
    expect(secretFacts(json, exit)).toEqual({
      secrets_clean: want.clean,
      secrets_count: want.count,
    });
  });
});

describe('gateFacts', () => {
  const facts = (extra: Partial<RepoFacts> = {}): RepoFacts => ({
    ...{ headSha: 'c'.repeat(40), baseIsAncestor: true, remoteBaseSha: 'd'.repeat(40) },
    ...{ baseOnRemoteBase: true, changesBaseSha: 'b'.repeat(40), changesJson: changes() },
    ...{ changesExit: 0, secretsJson: machine({ findings: [] }), secretsExit: 0 },
    ...{ originUrl: 'https://git.example.org/team/app.git', ancestors: [], ...extra },
  });

  it('passes the shas and flags of the VM with the parsed documents, and nothing else', () => {
    expect(gateFacts(facts(), true)).toEqual({
      ...{ base_is_ancestor: true, remote_base_sha: 'd'.repeat(40) },
      ...{ changes_base_sha: 'b'.repeat(40), base_on_remote_base: true, check_files: [] },
      ...{ skip_markers: [], changes_truncated: false, secrets_clean: true, secrets_count: 0 },
    });
  });

  it('never has the base an ancestor of a plan without a base sha', () => {
    expect(gateFacts(facts(), false).base_is_ancestor).toBe(false);
  });

  it.each(['', 'D'.repeat(40), 'd'.repeat(64), `${'d'.repeat(40)}\n`])(
    'sends a malformed sha %j as unknown',
    (bad) => {
      const out = gateFacts(facts({ remoteBaseSha: bad, changesBaseSha: bad }), true);
      expect(out.remote_base_sha).toBe('');
      expect(out.changes_base_sha).toBe('');
    },
  );
});

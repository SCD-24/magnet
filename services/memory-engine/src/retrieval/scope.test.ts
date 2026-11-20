import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import { describe, expect, it } from 'vitest';
import { bind, scopeSql } from './scope.js';

const MEMORY = `(source = 'memory' AND trust = 'trusted' AND (scope IN ('team', 'profile') OR (scope = 'private' AND agent_id = $agent::text)))`;
const TURN = `(source = 'turn' AND (thread_id = $thread::text OR agent_id = $agent::text))`;
const SKILL = `(source = 'skill' AND source_id = ANY($only_refs::text[]) AND (scope = 'all_agents' OR agent_id = $agent::text))`;
const FILE = `(source = 'file' AND ((scope = 'agent_folder' AND agent_id = $agent::text) OR (scope = 'shared' AND $shared_allowed::boolean AND NOT starts_with(source_path, 'uploads/')) OR (scope = 'upload' AND (source_path, file_sha256) IN (SELECT * FROM unnest($att_paths::text[], $att_shas::text[])))))`;
const CLAMP = `trust = 'trusted' AND taint = '{}' AND `;

describe('scopeSql', () => {
  const cases: [sources: RetrievalSource[], hasOnlyRefs: boolean, fragment: string][] = [
    [['memory'], true, `${CLAMP}(${MEMORY})`],
    [['skills'], true, `${CLAMP}(${SKILL})`],
    [['memory', 'skills'], true, `${CLAMP}(${MEMORY} OR ${SKILL})`],
    [['history'], true, `(${TURN})`],
    [['memory', 'history'], true, `(${MEMORY} OR ${TURN})`],
    [['history', 'skills'], true, `(${TURN} OR ${SKILL})`],
    [
      ['memory', 'history', 'skills', 'files'],
      true,
      `(${MEMORY} OR ${TURN} OR ${SKILL} OR ${FILE})`,
    ],
    [['files'], true, `(${FILE})`],
    [['memory', 'files'], true, `(${MEMORY} OR ${FILE})`],
    [['skills', 'files'], false, `(false OR ${FILE})`],
  ];

  it.each(cases)('writes one arm per requested source: %j', (sources, hasOnlyRefs, fragment) => {
    expect(scopeSql(sources, hasOnlyRefs)).toBe(fragment);
  });

  it('gives the skill arm `false` without only_refs, for every source set', () => {
    expect(scopeSql(['skills'], false)).toBe(`${CLAMP}(false)`);
    expect(scopeSql(['memory', 'skills'], false)).toBe(`${CLAMP}(${MEMORY} OR false)`);
    expect(scopeSql(['history', 'skills'], false)).toBe(`(${TURN} OR false)`);
    for (const sources of cases.map(([s]) => s)) {
      expect(scopeSql(sources, false)).not.toContain('$only_refs');
    }
  });

  it('requires trusted, untainted rows exactly when every source is trusted', () => {
    for (const [sources, , fragment] of cases) {
      const trusted = sources.every((s) => s === 'memory' || s === 'skills');
      expect(fragment.startsWith(CLAMP)).toBe(trusted);
    }
  });
});

describe('bind', () => {
  it('numbers each named parameter once, in order of first appearance', () => {
    const named = { agent: 'A', thread: 'T', only_refs: ['k'], unused: 1 };
    expect(bind(scopeSql(['history', 'skills'], true), named)).toEqual({
      text: `((source = 'turn' AND (thread_id = $1::text OR agent_id = $2::text)) OR (source = 'skill' AND source_id = ANY($3::text[]) AND (scope = 'all_agents' OR agent_id = $2::text)))`,
      values: ['T', 'A', ['k']],
    });
  });

  it('binds the file arm to the shared-root gate and the attachment paths and hashes', () => {
    const named = { agent: 'A', shared_allowed: true, att_paths: ['p'], att_shas: ['s'] };
    const { text, values } = bind(scopeSql(['files'], true), named);
    expect(values).toEqual(['A', true, ['p'], ['s']]);
    expect(text).toContain('unnest($3::text[], $4::text[])');
    expect(text).not.toMatch(/title|source_version/);
  });

  it('refuses a parameter without a value', () => {
    expect(() => bind('SELECT $missing', {})).toThrow('unbound parameter missing');
  });
});

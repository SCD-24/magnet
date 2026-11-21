import { describe, expect, it } from 'vitest';
import {
  DecideRepoStandardsBody,
  DEV_STANDARDS,
  DevStandardsDoc,
  emptyStandards,
  repoValueEffect,
  STANDARD_GROUPS,
  STANDARD_NOTES_MAX,
  STANDARD_TEXT_MAX,
  STANDARDS_ERROR_CODES,
  STYLE_TEXT_KEYS,
} from './dev-standards.js';

const CATALOGUE = {
  coding: ['max_file_lines', 'max_function_lines', 'max_nesting', 'naming', 'comments'],
  testing: [
    'tests_with_change',
    'failing_test_first_for_bugfix',
    'min_coverage_percent',
    'test_naming',
  ],
  security: ['no_secrets_in_code', 'validate_outside_input', 'dependency_policy'],
  version_control: ['commit_style', 'small_commits', 'branch_naming'],
  documentation: ['docs_with_change', 'public_api_docs', 'doc_style'],
  performance: ['no_quadratic_on_unbounded_input', 'performance_notes'],
  error_handling: ['no_silent_catch', 'error_style'],
};

const FULL = {
  coding: {
    max_file_lines: 400,
    max_function_lines: 25,
    max_nesting: 3,
    naming: 'camelCase',
    comments: 'Why only.',
    notes: 'n',
  },
  testing: {
    tests_with_change: true,
    failing_test_first_for_bugfix: false,
    min_coverage_percent: 80,
    test_naming: 'it reads',
  },
  security: {
    no_secrets_in_code: true,
    validate_outside_input: true,
    dependency_policy: 'Ask first.',
  },
  version_control: {
    commit_style: 'Imperative.',
    small_commits: true,
    branch_naming: 'topic/name',
  },
  documentation: { docs_with_change: true, public_api_docs: true, doc_style: 'Plain.' },
  performance: { no_quadratic_on_unbounded_input: true, performance_notes: 'Measure.' },
  error_handling: { no_silent_catch: true, error_style: 'Typed errors.' },
};

describe('catalogue', () => {
  it('holds the seven groups and every key by name', () => {
    expect(STANDARD_GROUPS.map((group) => group.id)).toEqual(Object.keys(CATALOGUE));
    for (const [group, keys] of Object.entries(CATALOGUE)) {
      expect(Object.keys(DEV_STANDARDS[group as keyof typeof CATALOGUE])).toEqual(keys);
    }
  });

  it('lists the style keys as seven text keys of the catalogue', () => {
    expect(STYLE_TEXT_KEYS).toHaveLength(7);
    for (const { group, key } of STYLE_TEXT_KEYS) {
      expect(DEV_STANDARDS[group][key]?.kind).toBe('text');
    }
  });

  it('names the error codes and the decide body', () => {
    expect(STANDARDS_ERROR_CODES).toEqual([
      'standards_invalid',
      'standards_changed',
      'standards_none',
    ]);
    expect(
      DecideRepoStandardsBody.safeParse({ sha256: 'a'.repeat(64), approve: true }).success,
    ).toBe(true);
    expect(
      DecideRepoStandardsBody.safeParse({ sha256: 'A'.repeat(64), approve: true }).success,
    ).toBe(false);
  });
});

describe('DevStandardsDoc', () => {
  it('parses {} and a full doc', () => {
    expect(DevStandardsDoc.parse({})).toEqual({});
    expect(DevStandardsDoc.parse(FULL)).toEqual(FULL);
    expect(emptyStandards({})).toBe(true);
    expect(emptyStandards({ coding: {} })).toBe(true);
    expect(emptyStandards(FULL)).toBe(false);
  });

  it.each([
    ['unknown group', { style: {} }],
    ['unknown key', { coding: { tabs: 2 } }],
    ['number below range', { coding: { max_file_lines: 49 } }],
    ['number above range', { testing: { min_coverage_percent: 101 } }],
    ['wrong kind', { security: { no_secrets_in_code: 'yes' } }],
    ['long text', { coding: { naming: 'x'.repeat(STANDARD_TEXT_MAX + 1) } }],
    ['long note', { coding: { notes: 'x'.repeat(STANDARD_NOTES_MAX + 1) } }],
  ])('refuses %s', (_name, doc) => {
    expect(DevStandardsDoc.safeParse(doc).success).toBe(false);
  });

  it('refuses a document over 16000 bytes', () => {
    const note = '\u4e2d'.repeat(STANDARD_NOTES_MAX);
    const small = { coding: { notes: note }, testing: { notes: note } };
    expect(DevStandardsDoc.safeParse(small).success).toBe(true);
    const doc = Object.fromEntries(STANDARD_GROUPS.map((group) => [group.id, { notes: note }]));
    expect(new TextEncoder().encode(JSON.stringify(doc)).length).toBeGreaterThan(16000);
    expect(DevStandardsDoc.safeParse(doc).success).toBe(false);
  });
});

describe('repoValueEffect', () => {
  it('number: stricter, equal and weaker', () => {
    expect(repoValueEffect('coding', 'max_file_lines', 400, 300)).toBe('apply');
    expect(repoValueEffect('coding', 'max_file_lines', 400, 400)).toBe('apply');
    expect(repoValueEffect('coding', 'max_file_lines', 400, 500)).toBe('pending');
    expect(repoValueEffect('testing', 'min_coverage_percent', 80, 90)).toBe('apply');
    expect(repoValueEffect('testing', 'min_coverage_percent', 80, 70)).toBe('pending');
  });

  it('number for a key the user left empty applies', () => {
    expect(repoValueEffect('coding', 'max_nesting', null, 9)).toBe('apply');
    expect(repoValueEffect('coding', 'max_nesting', undefined, 9)).toBe('apply');
  });

  it('switch: true applies, false is dropped', () => {
    expect(repoValueEffect('security', 'no_secrets_in_code', false, true)).toBe('apply');
    expect(repoValueEffect('security', 'no_secrets_in_code', true, false)).toBe('drop');
  });

  it('style text: empty key applies, differing text waits', () => {
    expect(repoValueEffect('coding', 'naming', null, 'snake_case')).toBe('apply');
    expect(repoValueEffect('coding', 'naming', 'camelCase', 'snake_case')).toBe('pending');
  });

  it('non-style text and notes wait', () => {
    expect(repoValueEffect('security', 'dependency_policy', null, 'Ask first.')).toBe('pending');
    expect(repoValueEffect('performance', 'performance_notes', null, 'Measure.')).toBe('pending');
    expect(repoValueEffect('coding', 'notes', null, 'A note.')).toBe('pending');
  });
});

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  ENGINEERING_SOURCE_SHA256,
  type SourceSkill,
  engineeringSource,
  engineeringSourceText,
} from './source.fixtures.js';

const EXPECTED_NAMES = [
  'test-builders',
  'adapters-for-unowned-classes',
  'composite-services',
  'decorators',
  'composition-root',
  'fakes',
  'strategy',
  'resilience',
  'repository-and-unit-of-work',
  'idempotency-and-outbox',
  'expand-contract-migrations',
  'optimistic-concurrency',
  'caching-strategy',
  'state-machines',
  'value-objects',
  'module-boundaries',
  'api-compatibility',
  'observability',
  'architecture-decision-records',
];
const MIN_BODY_CHARS = 2500;
const MAX_BODY_CHARS = 5000;
const MARKER_AND_NAME = /<!-- skill: (.+?) -->\n---\nname: (.+?)\n/g;

/** The names of the skills that fail a predicate, for readable assertions. */
function namesWhere(skills: SourceSkill[], failing: (skill: SourceSkill) => boolean): string[] {
  return skills.filter(failing).map((skill) => skill.name);
}

describe('engineering source document', () => {
  it('matches the pinned sha256', () => {
    const digest = createHash('sha256').update(engineeringSourceText()).digest('hex');
    expect(digest).toBe(ENGINEERING_SOURCE_SHA256);
  });

  it('yields the 19 skills in document order', () => {
    expect(engineeringSource().map((skill) => skill.name)).toEqual(EXPECTED_NAMES);
  });

  it('has a frontmatter name equal to its marker name', () => {
    const pairs = [...engineeringSourceText().matchAll(MARKER_AND_NAME)];
    expect(pairs.map(([, marker]) => marker)).toEqual(EXPECTED_NAMES);
    expect(pairs.filter(([, marker, name]) => marker !== name)).toEqual([]);
  });

  it('has a non-empty one-line description for every skill', () => {
    const skills = engineeringSource();
    expect(namesWhere(skills, ({ description }) => description.trim() === '')).toEqual([]);
    expect(namesWhere(skills, ({ description }) => description.includes('\n'))).toEqual([]);
  });

  it('starts every body with a heading and ends it with a table row', () => {
    const skills = engineeringSource();
    expect(namesWhere(skills, ({ body }) => !body.startsWith('# '))).toEqual([]);
    expect(namesWhere(skills, ({ body }) => !body.split('\n').at(-1)?.startsWith('|'))).toEqual([]);
  });

  it('has no body line that is a bare rule', () => {
    const skills = engineeringSource();
    expect(namesWhere(skills, ({ body }) => body.split('\n').includes('---'))).toEqual([]);
  });

  it('keeps every body between 2500 and 5000 characters', () => {
    const skills = engineeringSource();
    expect(
      namesWhere(
        skills,
        ({ body }) => body.length < MIN_BODY_CHARS || body.length > MAX_BODY_CHARS,
      ),
    ).toEqual([]);
  });
});

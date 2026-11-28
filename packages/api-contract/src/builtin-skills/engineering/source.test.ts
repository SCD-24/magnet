import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  ENGINEERING_SOURCE_SHA256,
  TESTING_SOURCE_SHA256,
  type SourceSkill,
  engineeringSource,
  engineeringSourceText,
  testingSource,
  testingSourceText,
} from './source.fixtures.js';

const ENGINEERING_NAMES = [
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
const TESTING_NAMES = ['test-selection', 'test-levels', 'tests-when-behaviour-changes'];
const MIN_BODY_CHARS = 2500;
const MARKER_AND_NAME = /<!-- skill: (.+?) -->\n---\nname: (.+?)\n/g;

const DOCUMENTS = [
  {
    label: 'engineering',
    sha256: ENGINEERING_SOURCE_SHA256,
    readText: engineeringSourceText,
    readSkills: engineeringSource,
    names: ENGINEERING_NAMES,
    maxBodyChars: 5000,
  },
  {
    label: 'testing',
    sha256: TESTING_SOURCE_SHA256,
    readText: testingSourceText,
    readSkills: testingSource,
    names: TESTING_NAMES,
    maxBodyChars: 6000,
  },
];

/** The names of the skills that fail a predicate, for readable assertions. */
function namesWhere(skills: SourceSkill[], failing: (skill: SourceSkill) => boolean): string[] {
  return skills.filter(failing).map((skill) => skill.name);
}

describe.each(DOCUMENTS)(
  '$label source document',
  ({ sha256, readText, readSkills, names, maxBodyChars }) => {
    it('matches the pinned sha256', () => {
      const digest = createHash('sha256').update(readText()).digest('hex');
      expect(digest).toBe(sha256);
    });

    it('yields its skills in document order', () => {
      expect(readSkills().map((skill) => skill.name)).toEqual(names);
    });

    it('has a frontmatter name equal to its marker name', () => {
      const pairs = [...readText().matchAll(MARKER_AND_NAME)];
      expect(pairs.map(([, marker]) => marker)).toEqual(names);
      expect(pairs.filter(([, marker, name]) => marker !== name)).toEqual([]);
    });

    it('has a non-empty one-line description for every skill', () => {
      const skills = readSkills();
      expect(namesWhere(skills, ({ description }) => description.trim() === '')).toEqual([]);
      expect(namesWhere(skills, ({ description }) => description.includes('\n'))).toEqual([]);
    });

    it('starts every body with a heading and ends it with a table row', () => {
      const skills = readSkills();
      expect(namesWhere(skills, ({ body }) => !body.startsWith('# '))).toEqual([]);
      expect(namesWhere(skills, ({ body }) => !body.split('\n').at(-1)?.startsWith('|'))).toEqual(
        [],
      );
    });

    it('has no body line that is a bare rule', () => {
      const skills = readSkills();
      expect(namesWhere(skills, ({ body }) => body.split('\n').includes('---'))).toEqual([]);
    });

    it(`keeps every body between ${MIN_BODY_CHARS} and ${maxBodyChars} characters`, () => {
      const skills = readSkills();
      expect(
        namesWhere(
          skills,
          ({ body }) => body.length < MIN_BODY_CHARS || body.length > maxBodyChars,
        ),
      ).toEqual([]);
    });
  },
);

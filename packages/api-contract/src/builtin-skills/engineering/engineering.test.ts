import { describe, expect, it } from 'vitest';

import { SKILL_DESCRIPTION_MAX } from '../../skills.js';
import {
  OUTSIDE_NAME_HASHES,
  SKILL_TEXT_MAX,
  edgeLineProblems,
  outsideNameProblems,
  skillFacts,
  unknownTokenProblems,
} from '../consistency.js';
import { ENGINEERING_SKILL_KEYS, type EngineeringSkill } from '../engineering-skill.js';
import { ENGINEERING_BUILTIN_SKILLS } from './index.js';
import { engineeringSource, type SourceSkill } from './source.fixtures.js';

/** The only body edits against the source document. */
const ADAPTATIONS = [
  {
    key: 'test-builders',
    from: " Create ids with the product's own function and use its real insert path. See `producible-fixtures`.",
    to: " Create ids with the product's own function and use its real insert path.",
  },
];

/** Skills whose source description is too long and ships shortened. */
const SHORTENED = [
  'test-builders',
  'composite-services',
  'decorators',
  'fakes',
  'strategy',
  'idempotency-and-outbox',
];

const SOURCE = new Map(engineeringSource().map((skill) => [skill.name, skill]));
const TOOLS = skillFacts().tools;

/** The source entry of a shipped skill. */
function sourceOf(key: string): SourceSkill {
  const source = SOURCE.get(key);
  if (source === undefined) throw new Error(`no source skill '${key}'`);
  return source;
}

/** The source body with the adaptations of its key applied. */
function adaptedBody(key: string): string {
  return ADAPTATIONS.filter((adaptation) => adaptation.key === key).reduce(
    (body, { from, to }) => body.replace(from, () => to),
    sourceOf(key).body,
  );
}

// skillProblems and imageProblems are not run: the code spans of these skills are pseudo-code,
// not commands of the VM image, and they name no tool action.
/** Every text problem of one shipped skill. */
function textProblems({ description, instructions }: EngineeringSkill): string[] {
  const text = `${description}\n${instructions}`;
  return [
    ...edgeLineProblems(instructions),
    ...outsideNameProblems(text, OUTSIDE_NAME_HASHES),
    ...unknownTokenProblems(text, TOOLS),
  ];
}

describe('engineering built-in skills', () => {
  it('ships the 19 keys in source order', () => {
    const keys = ENGINEERING_BUILTIN_SKILLS.map((skill) => skill.key);
    expect(keys).toHaveLength(19);
    expect(keys).toEqual([...ENGINEERING_SKILL_KEYS]);
    expect(keys).toEqual([...SOURCE.keys()]);
  });

  it.each(ENGINEERING_BUILTIN_SKILLS)('$key is a well formed opt-in skill', (skill) => {
    expect(skill).toMatchObject({ name: skill.key, optIn: true, requires: [] });
    expect(skill.description.length).toBeLessThanOrEqual(SKILL_DESCRIPTION_MAX);
    expect(skill.instructions.length).toBeLessThanOrEqual(SKILL_TEXT_MAX);
    expect(textProblems(skill)).toEqual([]);
  });

  it.each(ENGINEERING_BUILTIN_SKILLS)(
    '$key does not name the skill that was not supplied',
    ({ description, instructions }) => {
      expect(`${description}\n${instructions}`).not.toContain('producible-fixtures');
    },
  );
});

describe('engineering skill texts against their source', () => {
  it.each(ADAPTATIONS)('adapts $key at exactly one place', ({ key, from }) => {
    expect(sourceOf(key).body.split(from)).toHaveLength(2);
  });

  it.each(ENGINEERING_BUILTIN_SKILLS)('$key ships its source body', ({ key, instructions }) => {
    expect(instructions).toBe(adaptedBody(key));
  });

  it.each(ENGINEERING_BUILTIN_SKILLS)(
    '$key ships its source description unless it is too long',
    ({ key, description }) => {
      const source = sourceOf(key).description;
      if (!SHORTENED.includes(key)) return expect(description).toBe(source);
      expect(source.length).toBeGreaterThan(SKILL_DESCRIPTION_MAX);
      expect(description).not.toBe(source);
    },
  );
});

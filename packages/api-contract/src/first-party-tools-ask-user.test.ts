import { readFileSync } from 'node:fs';
import { QUESTION_MAX_OPTIONS, questionAskedPayloadSchema } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FIRST_PARTY_ACTIONS_EVER } from './first-party-actions-ever.js';
import {
  ASK_USER_DESCRIPTION,
  ASK_USER_DESCRIPTION_MAX,
  ASK_USER_DESTINATION,
  ASK_USER_LABEL_MAX,
  ASK_USER_QUESTION_MAX,
  ASK_USER_RISK_CLASSES,
  ASK_USER_SCHEMA,
  ASK_USER_TOOL_ID,
  ASK_USER_TTL_MAX_MINUTES,
} from './first-party-tools-ask-user.js';
import {
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_IDS,
  FIRST_PARTY_TOOL_SEEDS,
} from './first-party-tools.js';
import { SETUP_ONLY_TOOL_IDS, isSetupOnlyTool } from './setups.js';
import { TOOL_DISPLAY_NAMES, TOOL_RISKS } from './tool-catalog.js';

// The ask_user@1 seed that migration 0241 writes into tools.tool and tools.tool_version. The seed
// here must stay equal to it, so the test reads the literals out of the committed migration.
const MIGRATION = new URL('../../../db/migrations/0241_ask_user_tool.sql', import.meta.url);
const SQL = readFileSync(MIGRATION, 'utf8');

/** The seed row of the migration: id, name, description, schema and risk classes. */
const SEED_ROW =
  /\(\s*'([^']*)',\s*'([^']*)',\s*'([^']*)',\s*\$json\$([\s\S]*?)\$json\$::jsonb,\s*'([^']*)'::jsonb\s*\)/;

// 0293 rewrites only the schema of that row (the #958 wording); the seed is 0241's with 0293's schema.
const WORDING_SQL = readFileSync(
  new URL('../../../db/migrations/0293_ask_user_wording_958.sql', import.meta.url),
  'utf8',
);
const wordingSchema = (): unknown => {
  const match = /new_schema constant jsonb := \$json\$([\s\S]*?)\$json\$::jsonb;/.exec(WORDING_SQL);
  if (!match) throw new Error('no schema in migration 0293');
  return JSON.parse(match[1] ?? '') as unknown;
};

// 0302 rewrites only the description of that row (the #958 help line; 0297 was the first version).
const HELP_SQL = readFileSync(
  new URL('../../../db/migrations/0302_ask_user_help_line_channels_958.sql', import.meta.url),
  'utf8',
);
const helpLine = (): string => {
  const match = /new_description constant text := \$desc\$([\s\S]*?)\$desc\$;/.exec(HELP_SQL);
  if (!match) throw new Error('no description in migration 0302');
  return match[1] ?? '';
};

const migrationSeed = (): Record<string, unknown> => {
  const match = SEED_ROW.exec(SQL);
  if (!match) throw new Error('no seed row in migration 0241');
  const [, id, name, description, schema, risk] = match;
  return {
    id,
    name,
    kind: 'builtin',
    description,
    schema: JSON.parse(schema ?? '') as unknown,
    riskClasses: JSON.parse(risk ?? '') as unknown,
  };
};

type Action = { description: string; destination: string; input_schema: Record<string, unknown> };
const actions = ASK_USER_SCHEMA.actions as Record<string, Action>;
const input = z.fromJSONSchema(actions.ask?.input_schema ?? {});

const ok = {
  question: 'Which branch should I deploy?',
  options: [
    { id: 'main', label: 'main' },
    { id: 'dev', label: 'dev', description: 'The staging branch.' },
  ],
};

/** The question.asked payload the worker would build from a model input. */
const payload = (value: Record<string, unknown>): Record<string, unknown> => ({
  id: '01AAAAAAAAAAAAAAAAAAAAAAB1',
  threadId: '01AAAAAAAAAAAAAAAAAAAAAAB2',
  agentId: '01AAAAAAAAAAAAAAAAAAAAAAB3',
  question: value['question'],
  options: value['options'],
  ...(value['multiple'] === undefined ? {} : { multiple: value['multiple'] }),
  expiresAt: '2026-11-27T12:00:00.000Z',
});

const options = (n: number): { id: string; label: string }[] =>
  Array.from({ length: n }, (_, i) => ({ id: `o${String(i)}`, label: `Option ${String(i)}` }));

describe('ask_user tool seed', () => {
  const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === ASK_USER_TOOL_ID);

  it('is a valid seed with one write-reversible action to the ask_user destination', () => {
    expect(seed).toEqual({
      id: 'ask_user',
      name: 'ask_user',
      kind: 'builtin',
      description: ASK_USER_DESCRIPTION,
      schema: ASK_USER_SCHEMA,
      riskClasses: ASK_USER_RISK_CLASSES,
    });
    expect(ASK_USER_DESCRIPTION.length).toBeGreaterThan(0);
    expect(ASK_USER_SCHEMA.allowed_domains).toEqual([ASK_USER_DESTINATION]);
    expect(ASK_USER_DESTINATION).toBe('internal:ask_user');
    expect(Object.keys(actions)).toEqual(['ask']);
    expect(actions.ask?.destination).toBe(ASK_USER_DESTINATION);
    expect(actions.ask?.description).toContain('2 to 6 short options');
    expect(actions.ask?.description).toContain('never put secrets');
    // #958: when to ask and when not to, within the 600 characters the spec allows.
    expect(actions.ask?.description).toContain('a wrong guess would cost them work');
    expect(actions.ask?.description).toContain('Do not ask what you can find out yourself');
    expect(actions.ask?.description.length).toBeLessThanOrEqual(600);
    expect(actions.ask?.input_schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['question', 'options'],
    });
    expect(ASK_USER_RISK_CLASSES).toEqual({ ask: 'write-reversible' });
    for (const risk of Object.values(ASK_USER_RISK_CLASSES)) expect(TOOL_RISKS).toContain(risk);
    expect(FIRST_PARTY_ACTIONS_EVER['ask_user']).toEqual({ ask: 'write-reversible' });
    expect(TOOL_DISPLAY_NAMES.ask_user).toBe('Ask the user');
  });

  it.each([
    ['a minimal input', ok],
    ['one option', { ...ok, options: options(1) }],
    ['the most options', { ...ok, options: options(QUESTION_MAX_OPTIONS) }],
    ['multiple', { ...ok, multiple: true }],
    ['the longest question', { ...ok, question: 'q'.repeat(ASK_USER_QUESTION_MAX) }],
    [
      'the longest option id, label and description',
      {
        ...ok,
        options: [
          {
            id: 'i'.repeat(64),
            label: 'l'.repeat(ASK_USER_LABEL_MAX),
            description: 'd'.repeat(ASK_USER_DESCRIPTION_MAX),
          },
        ],
      },
    ],
  ])('input schema accepts %s, as the question.asked payload does', (_name, value) => {
    expect(input.safeParse(value).success).toBe(true);
    expect(questionAskedPayloadSchema.safeParse(payload(value)).success).toBe(true);
  });

  it.each([
    ['missing question', { options: ok.options }],
    ['empty question', { ...ok, question: '' }],
    ['question over the limit', { ...ok, question: 'q'.repeat(ASK_USER_QUESTION_MAX + 1) }],
    ['missing options', { question: 'x' }],
    ['no options', { ...ok, options: [] }],
    ['too many options', { ...ok, options: options(QUESTION_MAX_OPTIONS + 1) }],
    ['an option without a label', { ...ok, options: [{ id: 'a' }] }],
    ['an empty option id', { ...ok, options: [{ id: '', label: 'A' }] }],
    ['an option id over the limit', { ...ok, options: [{ id: 'i'.repeat(65), label: 'A' }] }],
    [
      'a label over the limit',
      { ...ok, options: [{ id: 'a', label: 'l'.repeat(ASK_USER_LABEL_MAX + 1) }] },
    ],
    [
      'a description over the limit',
      {
        ...ok,
        options: [{ id: 'a', label: 'A', description: 'd'.repeat(ASK_USER_DESCRIPTION_MAX + 1) }],
      },
    ],
    ['multiple that is no boolean', { ...ok, multiple: 'yes' }],
  ])('input schema refuses %s, as the question.asked payload does', (_name, value) => {
    expect(input.safeParse(value).success).toBe(false);
    expect(questionAskedPayloadSchema.safeParse(payload(value)).success).toBe(false);
  });

  it.each([
    ['ttl 1', 1, true],
    ['the longest ttl', ASK_USER_TTL_MAX_MINUTES, true],
    ['ttl 0', 0, false],
    ['ttl over a week', ASK_USER_TTL_MAX_MINUTES + 1, false],
    ['a fractional ttl', 1.5, false],
  ])('input schema bounds ttl_minutes: %s', (_name, ttl, valid) => {
    expect(input.safeParse({ ...ok, ttl_minutes: ttl }).success).toBe(valid);
  });

  it('refuses an extra property, an extra option key included', () => {
    expect(input.safeParse({ ...ok, bogus: 1 }).success).toBe(false);
    expect(input.safeParse({ ...ok, options: [{ id: 'a', label: 'A', x: 1 }] }).success).toBe(
      false,
    );
  });

  it('deep-equals the ask_user@1 seed in migration 0241, with the schema of 0293 and the description of 0302', () => {
    expect({ ...migrationSeed(), schema: wordingSchema(), description: helpLine() }).toEqual(seed);
  });

  it('has the help line of the design spec as its description, one short sentence pair', () => {
    expect(ASK_USER_DESCRIPTION).toBe(
      'Lets this agent pause a task and ask you a question with options. It waits until you answer or the question expires. Questions show in the app. In Slack, Teams, email and text the agent asks in its reply instead.',
    );
  });

  it('has a 0241 schema that differs from the seed only in the ask description (0293)', () => {
    const first = migrationSeed().schema as { actions: { ask: { description: string } } };
    const now = ASK_USER_SCHEMA as { actions: { ask: { description: string } } };
    expect(first.actions.ask.description).not.toBe(now.actions.ask.description);
    const strip = (v: typeof first) => ({
      ...v,
      actions: { ask: { ...v.actions.ask, description: '' } },
    });
    expect(strip(first)).toEqual(strip(now));
  });

  it('is an opt-in first-party tool: not setup-only, not a new-agent default (#958)', () => {
    expect(FIRST_PARTY_TOOL_IDS.at(-2)).toBe('ask_user');
    expect(FIRST_PARTY_TOOL_SEEDS.at(-2)?.id).toBe('ask_user');
    expect(DEFAULT_AGENT_TOOLS.map((t) => t.tool_id)).not.toContain('ask_user');
    expect(SETUP_ONLY_TOOL_IDS).not.toContain('ask_user');
    expect(isSetupOnlyTool('ask_user')).toBe(false);
  });
});

describe('migration 0241', () => {
  it('sets the lock timeout before its first table, trigger or policy change', () => {
    const statements = SQL.replace(/^\s*--.*$/gm, '');
    const timeout = statements.indexOf("SET LOCAL lock_timeout = '5s';");
    const firstChange = statements.search(/ALTER TABLE|CREATE TRIGGER|DROP TRIGGER|ALTER POLICY/);
    expect(statements.trimStart().startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    expect(timeout).toBeGreaterThanOrEqual(0);
    expect(firstChange).toBeGreaterThan(timeout);
  });

  it('names ask_user in the CHECK, both grant policies, both default-rule policies and purge', () => {
    const lists = SQL.match(/\('web_fetch', [^)]*\)/g) ?? [];
    expect(lists).toHaveLength(6);
    // The ids as they stood when 0241 shipped: later tools append to FIRST_PARTY_TOOL_IDS.
    const ids = FIRST_PARTY_TOOL_IDS.slice(0, FIRST_PARTY_TOOL_IDS.indexOf('ask_user') + 1);
    for (const list of lists) {
      expect(list).toBe(`(${ids.map((id) => `'${id}'`).join(', ')})`);
    }
  });
});

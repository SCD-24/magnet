import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  LEVELS,
  OR_REASONING,
  apiAuth,
  oauthAuth,
  request,
  silent,
  useFakeProvider,
  withEffort,
} from './effort-wire.test.helpers.js';
import { buildAdapters } from './main.js';
import type { Effort, ProviderAdapter, ProviderAuth } from './providers/types.js';

const wire = useFakeProvider();
const update = process.env['UPDATE_EFFORT_FIXTURES'] === '1';
const FIXTURES = new URL('./__fixtures__/effort-wire/', import.meta.url);

type Body = Record<string, unknown>;
type Recorded = Record<Effort | 'unset', Body>;

interface Case {
  name: string;
  adapter: (adapters: ReturnType<typeof buildAdapters>) => ProviderAdapter;
  model: string;
  auth?: ProviderAuth;
  config?: Record<string, unknown>;
}

const CASES: Case[] = [
  { name: 'anthropic-effort-mode', adapter: (a) => a.anthropic, model: 'claude-opus-4-6' },
  {
    name: 'anthropic-effort-mode-oauth',
    adapter: (a) => a.anthropic,
    model: 'claude-sonnet-4-6',
    auth: oauthAuth,
  },
  { name: 'anthropic-thinking-budget', adapter: (a) => a.anthropic, model: 'claude-haiku-4-5' },
  { name: 'openai-chat-completions', adapter: (a) => a.openai, model: 'gpt-5' },
  { name: 'openrouter', adapter: (a) => a.openrouter, model: OR_REASONING },
  { name: 'chatgpt-responses', adapter: (a) => a.chatgpt, model: 'gpt-5', auth: oauthAuth },
  { name: 'gemini-interactions', adapter: (a) => a.gemini, model: 'gemini-4-hydrogen' },
  {
    name: 'gemini-interactions-two-levels',
    adapter: (a) => a.gemini,
    model: 'gemini-3-pro-preview',
  },
  {
    name: 'gemini-openai-compat',
    adapter: (a) => a.gemini,
    model: 'gemini-2.5-pro',
    config: { GEMINI_API: 'openai_compat' },
  },
];

function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)]);
}

const EFFORT_KEY = /reason|think|effort|^include$/i;

async function record(c: Case, effort: Effort | undefined): Promise<Body> {
  wire.reset();
  const adapters = buildAdapters({ ...wire.config(), ...c.config }, silent);
  const req = request({ model: c.model, context: 'ctx', maxTokens: 4096, ...withEffort(effort) });
  await c.adapter(adapters).generate(c.auth ?? apiAuth, req);
  return wire.sent().body;
}

async function recordAll(c: Case): Promise<Recorded> {
  const out: Partial<Recorded> = {};
  for (const effort of LEVELS) out[effort ?? 'unset'] = await record(c, effort);
  return out as Recorded;
}

function withoutEffort(body: Body): Body {
  const effortOnly = (k: string) =>
    EFFORT_KEY.test(k) || k === 'output_config' || k === 'max_tokens';
  const drop = (k: string, v: unknown) => (effortOnly(k) ? undefined : v);
  return JSON.parse(JSON.stringify(body, drop)) as Body;
}

describe('recorded effort wire bodies', () => {
  describe.each(CASES)('$name', (c) => {
    it('matches the checked-in body for unset, low, medium and high', async () => {
      const recorded = await recordAll(c);
      const file = new URL(`${c.name}.json`, FIXTURES);
      if (update) writeFileSync(file, `${JSON.stringify(recorded, null, 2)}\n`);
      expect(recorded).toEqual(JSON.parse(readFileSync(file, 'utf8')));
    });

    it('adds no reasoning, thinking or effort key when the effort is unset', async () => {
      expect(keysOf(await record(c, undefined)).filter((k) => EFFORT_KEY.test(k))).toEqual([]);
    });

    it('changes only effort-related fields between levels', async () => {
      const recorded = await recordAll(c);
      for (const level of ['low', 'medium', 'high'] as const) {
        expect(withoutEffort(recorded[level])).toEqual(withoutEffort(recorded.unset));
      }
    });
  });
});

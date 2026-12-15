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

/**
 * Recorded wire bodies of every /effort level (Refs #23). The real adapters and SDK clients send
 * to a loopback fake provider, and the whole JSON body that reached the socket is compared with a
 * checked-in file under `__fixtures__/effort-wire/`: one file per provider flavour and model, one
 * entry per level (`unset`, `low`, `medium`, `high`). Nothing here uses a provider key or the
 * internet.
 *
 * What this proves: the request we send keeps the shape the fixtures record, and a level change
 * moves only the effort fields. What it cannot prove: that a live provider accepts it (no 400).
 * That check needs real keys and stays open on #23.
 *
 * The fixtures are not captures of live traffic: they are what the adapters send today, reviewed
 * against each provider's documented request shape. To change one on purpose, run with
 * `UPDATE_EFFORT_FIXTURES=1` and review the diff.
 */

const wire = useFakeProvider();
const update = process.env['UPDATE_EFFORT_FIXTURES'] === '1';
const FIXTURES = new URL('./__fixtures__/effort-wire/', import.meta.url);

type Body = Record<string, unknown>;
type Recorded = Record<Effort | 'unset', Body>;

interface Case {
  /** Fixture file name, without `.json`. */
  name: string;
  adapter: (adapters: ReturnType<typeof buildAdapters>) => ProviderAdapter;
  model: string;
  auth?: ProviderAuth;
  /** Overrides of the gateway config (for example the Gemini API in use). */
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

/** Every key anywhere in a JSON value. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)]);
}

/** Keys that switch thinking on, whatever the provider calls them. */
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

/** The body without effort keys and without max_tokens (the budget mode raises it). */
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

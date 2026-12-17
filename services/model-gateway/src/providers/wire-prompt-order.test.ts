/**
 * #16 P1, P2, P8 at the wire: for every provider adapter, the shared base (`system`) is the first
 * text the model reads, and the agent's profile (`context`) follows it. Two agents with the same
 * base and tools send a byte-identical leading part and differ only after it; editing only the
 * profile moves no byte before the profile. A provider caches a request by its leading bytes, so
 * this is the property the split exists for. No network: the pure request builders only.
 */
import { describe, expect, it } from 'vitest';
import { buildAnthropicParams } from './anthropic.js';
import { buildGeminiBody } from './gemini-interactions-request.js';
import { buildResponsesBody } from './openai-chatgpt.js';
import { buildOaiParams } from './openai-compat.js';
import type { ProviderRequest } from './types.js';

const BASE = '<your_environment>\nTools you have:\n- files: read\n</your_environment>';
const SEP = '\n\n';
const TOOL = { name: 'files_read', description: 'read', input_schema: { type: 'object' as const } };

function req(context: string, over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    ...{ model: 'gemini-2.5-pro', system: BASE, context, tools: [TOOL] },
    ...{ messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, prefixHash: 'h', taskId: 't' },
    ...over,
  };
}

/** Every text the model reads as instructions, in wire order, joined the way the model sees it. */
type Wire = (r: ProviderRequest) => string;

const text = (blocks: readonly { text: string }[] | undefined): string =>
  (blocks ?? []).map((b) => b.text).join(SEP);

const WIRES: readonly (readonly [string, Wire])[] = [
  ['anthropic', (r) => text(buildAnthropicParams(r, '5m').system as { text: string }[])],
  [
    'anthropic oauth (identity line first)',
    (r) => {
      const blocks = buildAnthropicParams(r, '5m', 'oauth').system as { text: string }[];
      return text(blocks.slice(1));
    },
  ],
  [
    'openai',
    (r) =>
      buildOaiParams('openai', r)
        .messages.filter((m) => m.role === 'system')
        .map((m) => String(m.content))
        .join(SEP),
  ],
  [
    'openrouter anthropic/ (cache breakpoints)',
    (r) =>
      buildOaiParams('openrouter', { ...r, model: 'anthropic/claude' })
        .messages.filter((m) => m.role === 'system')
        .map((m) => text(m.content as { text: string }[]))
        .join(SEP),
  ],
  ['chatgpt responses', (r) => String(buildResponsesBody(r).instructions)],
  ['gemini interactions', (r) => String(buildGeminiBody(r).system_instruction)],
];

function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

describe.each(WIRES)('%s: the base leads the wire, the profile follows (#16)', (_name, wire) => {
  const profileA = 'You are @a (Agent A).\n\nInstructions v1';

  it('puts the base first and the profile right after it', () => {
    expect(wire(req(profileA))).toBe(`${BASE}${SEP}${profileA}`);
  });

  it('sends the same leading bytes for two agents with different profiles', () => {
    const a = wire(req(profileA));
    const b = wire(req('You are @b (Agent B).\n\nSomething else', { taskId: 'other' }));
    expect(a.startsWith(BASE + SEP)).toBe(true);
    expect(b.startsWith(BASE + SEP)).toBe(true);
    expect(commonPrefix(a, b)).toBeGreaterThanOrEqual((BASE + SEP).length);
  });

  it('moves no byte before the edited profile text (P8: next turn gets it, base stays)', () => {
    const before = wire(req(profileA));
    const after = wire(req(profileA.replace('v1', 'v2')));
    expect(after).toContain('Instructions v2');
    expect(after).not.toContain('Instructions v1');
    expect(commonPrefix(before, after)).toBe(
      `${BASE}${SEP}You are @a (Agent A).\n\nInstructions v`.length,
    );
  });

  it('puts a different base before any profile text, so two bases never share a prefix', () => {
    const other = wire(req(profileA, { system: BASE.replace('files: read', 'files: write') }));
    expect(commonPrefix(wire(req(profileA)), other)).toBeLessThan(BASE.length);
  });

  it('carries no profile text when the base is the only text', () => {
    expect(wire(req(''))).toBe(BASE);
  });
});

describe('the tool array is the same for two agents with the same tools (#16 P3)', () => {
  it('anthropic and openai-compat send identical tools whatever the profile', () => {
    const a = req('profile A');
    const b = req('profile B', { taskId: 'other' });
    expect(JSON.stringify(buildAnthropicParams(b, '5m').tools)).toBe(
      JSON.stringify(buildAnthropicParams(a, '5m').tools),
    );
    expect(JSON.stringify(buildOaiParams('openai', b).tools)).toBe(
      JSON.stringify(buildOaiParams('openai', a).tools),
    );
  });
});

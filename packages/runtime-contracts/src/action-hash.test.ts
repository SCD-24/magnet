import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  actionHash,
  canonicalize,
  INTERNAL_ROUTINES_DESTINATION,
  routineActionEnvelope,
  routineActionRequestSchema,
  routineActionResponseSchema,
  type ActionEnvelope,
} from './action-hash.js';

/*
 * Shared vectors: crates/action-hash/tests/vectors.rs reads the same file, so this canonicalizer
 * and Action Hash and the Rust Policy Guard's are pinned to identical bytes, hashes and rejections.
 */
interface Vectors {
  envelope: Omit<ActionEnvelope, 'tool_ref' | 'arguments'>;
  cases: {
    name: string;
    tool_ref: string;
    input: string;
    canonical: string;
    canonical_sha256: string;
    action_hash: string;
  }[];
  reject: { name: string; input: string }[];
}

const FILE = new URL('../../../crates/action-hash/testdata/vectors.json', import.meta.url);
const vectors = JSON.parse(readFileSync(FILE, 'utf8')) as Vectors;

const text = (v: unknown): string => new TextDecoder().decode(canonicalize(v));
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** The check the Rust side makes: the bytes must parse and already be canonical. */
function acceptsAsArguments(raw: string): boolean {
  try {
    return text(JSON.parse(raw)) === raw;
  } catch {
    return false;
  }
}

describe('canonicalize', () => {
  it('sorts keys by UTF-16 code units (RFC 8785 sorting example)', () => {
    const input = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      דּ: 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '\u{1f600}': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      ö: 'Latin Small Letter O With Diaeresis',
    };
    const keys = [...text(input).matchAll(/"((?:[^"\\]|\\.)*)":"/g)].map((m) => m[1]);
    expect(keys).toEqual(['\\r', '1', '\u0080', 'ö', '€', '\u{1f600}', 'דּ']);
  });

  it('sorts nested keys and keeps array order', () => {
    expect(text({ b: [3, 1, { z: 1, a: 2 }], a: null })).toBe('{"a":null,"b":[3,1,{"a":2,"z":1}]}');
  });

  it('serialises numbers per ECMAScript', () => {
    expect(text([1e21, -0, 1e-7, 0.5, 100])).toBe('[1e+21,0,1e-7,0.5,100]');
  });

  it('escapes strings', () => {
    expect(text('a"b\\c\n\u0001')).toBe('"a\\"b\\\\c\\n\\u0001"');
  });

  it('encodes as UTF-8 bytes', () => {
    expect(canonicalize('€')).toEqual(new Uint8Array([0x22, 0xe2, 0x82, 0xac, 0x22]));
  });

  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['undefined', undefined],
    ['function', () => 1],
    ['symbol', Symbol('s')],
    ['bigint', BigInt(1)],
    ['nested undefined', { a: undefined }],
    ['lone surrogate', '\ud800'],
    ['lone surrogate key', { '\udc00': 1 }],
    // eslint-disable-next-line no-sparse-arrays
    ['sparse array', [, 1]],
    ['Date', { when: new Date(0) }],
    ['Map', new Map([['a', 1]])],
  ])('rejects %s', (_name, value) => {
    expect(() => canonicalize(value)).toThrow(TypeError);
  });
});

describe('shared Rust/TS vectors', () => {
  it('has the vectors', () => {
    expect(vectors.cases.length).toBeGreaterThan(30);
    expect(vectors.reject.length).toBeGreaterThan(10);
  });

  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const parsed: unknown = JSON.parse(c.input);
    expect(text(parsed)).toBe(c.canonical);
    expect(sha256(c.canonical)).toBe(c.canonical_sha256);
    expect(acceptsAsArguments(c.canonical)).toBe(true);
    const envelope = { ...vectors.envelope, tool_ref: c.tool_ref, arguments: parsed };
    expect(hex(await actionHash(envelope))).toBe(c.action_hash);
  });

  it.each(vectors.reject.map((r) => [r.name, r] as const))('rejects %s', (_name, r) => {
    expect(acceptsAsArguments(r.input)).toBe(false);
  });
});

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const DECISION = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const CREATE_ARGS = { name: 'Digest', cron: '0 9 * * *', timezone: 'UTC', prompt: 'sum up' };
const parts = {
  userId: USER,
  agentId: AGENT,
  taskId: TASK,
  toolRef: 'routines@1:create',
  arguments: CREATE_ARGS,
};

describe('routineActionEnvelope', () => {
  it('fixes kind, destination and credential handle and canonicalizes to the Guard envelope', () => {
    expect(text(routineActionEnvelope(parts))).toBe(
      `{"agent_id":"${AGENT}","arguments":{"cron":"0 9 * * *","name":"Digest","prompt":"sum up",` +
        `"timezone":"UTC"},"credential_handle":"","destination":"${INTERNAL_ROUTINES_DESTINATION}",` +
        `"kind":"TOOL_CALL","task_id":"${TASK}","tool_ref":"routines@1:create","user_id":"${USER}"}`,
    );
  });

  it('hashes as SHA-256 of that canonical form and binds every part', async () => {
    const envelope = routineActionEnvelope(parts);
    const base = hex(await actionHash(envelope));
    expect(base).toBe(sha256(text(envelope)));
    for (const changed of [
      { ...parts, taskId: DECISION },
      { ...parts, toolRef: 'routines@1:delete' },
      { ...parts, arguments: { ...CREATE_ARGS, prompt: 'other' } },
    ]) {
      expect(hex(await actionHash(routineActionEnvelope(changed)))).not.toBe(base);
    }
  });
});

describe('routineActionRequestSchema', () => {
  const request = { decisionId: DECISION, requestId: REQUEST, ...parts };

  it('accepts a mutation and passes arguments through so they hash as the Guard hashed them', async () => {
    const parsed = routineActionRequestSchema.parse(JSON.parse(JSON.stringify(request)));
    expect(parsed).toEqual(request);
    expect(hex(await actionHash(routineActionEnvelope(parsed)))).toBe(
      hex(await actionHash(routineActionEnvelope(parts))),
    );
  });

  it.each(['create', 'update', 'pause', 'resume', 'delete'])('accepts routines@2:%s', (action) => {
    expect(
      routineActionRequestSchema.safeParse({ ...request, toolRef: `routines@2:${action}` }).success,
    ).toBe(true);
  });

  it.each([
    ['list action', { toolRef: 'routines@1:list' }],
    ['other tool', { toolRef: 'files@1:create' }],
    ['suffixed tool ref', { toolRef: 'routines@1:create2' }],
    ['system user', { userId: '00000000000000000000000000' }],
    ['non-ULID decision id', { decisionId: 'd1' }],
    ['array arguments', { arguments: [] }],
    ['extra key', { action: 'create' }],
  ])('rejects %s', (_name, patch) => {
    expect(routineActionRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false);
  });
});

describe('routineActionResponseSchema', () => {
  it('accepts a result or a tool error text', () => {
    expect(routineActionResponseSchema.parse({ ok: true, result: { deleted: 'r' } })).toEqual({
      ok: true,
      result: { deleted: 'r' },
    });
    expect(routineActionResponseSchema.parse({ ok: false, text: 'not_found: no' }).ok).toBe(false);
  });

  it('rejects an error without text', () => {
    expect(routineActionResponseSchema.safeParse({ ok: false, result: 1 }).success).toBe(false);
  });

  it('accepts a success without result, as zod 3 did, keeping the key absent', () => {
    const parsed = routineActionResponseSchema.parse({ ok: true });
    expect(parsed).toEqual({ ok: true });
    expect(Object.keys(parsed)).toEqual(['ok']);
  });
});

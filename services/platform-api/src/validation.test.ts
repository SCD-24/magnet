import type { ServerResponse } from 'node:http';
import { CreateRoom, zod3MaxItems } from '@magnet/api-contract';
import { ROOM_MAX_AGENTS } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { invalidBody, invalidField } from './rooms-http.js';
import { parseBody, safeParseZod3Refined } from './validation.js';

const HTTP_BAD_REQUEST = 400;
const fakeRes = (): ServerResponse =>
  ({ writeHead: vi.fn(), end: vi.fn() }) as unknown as ServerResponse;
const body = (res: ServerResponse): unknown =>
  JSON.parse((res.end as ReturnType<typeof vi.fn>).mock.calls[0][0] as string);
const schema = z.object({ name: z.string(), a: z.object({ b: z.number() }) }).strict();

describe('parseBody', () => {
  it('returns the data and writes nothing on success', () => {
    const res = fakeRes();
    expect(parseBody(schema, { name: 'x', a: { b: 1 } }, res)).toEqual({ name: 'x', a: { b: 1 } });
    expect(res.writeHead).not.toHaveBeenCalled();
  });

  it('names a top-level field', () => {
    const res = fakeRes();
    expect(parseBody(schema, { name: 1, a: { b: 1 } }, res)).toBeUndefined();
    expect(res.writeHead).toHaveBeenCalledWith(HTTP_BAD_REQUEST, expect.anything());
    expect(body(res)).toEqual({ code: 'invalid_body', message: 'invalid fields: name' });
  });

  it('names each segment of a nested path', () => {
    const res = fakeRes();
    parseBody(schema, { name: 'x', a: { b: 'no' } }, res);
    expect(body(res)).toEqual({ code: 'invalid_body', message: 'invalid fields: a, b' });
  });

  it('names unknown keys', () => {
    const res = fakeRes();
    parseBody(schema, { name: 'x', a: { b: 1 }, extra: 1, more: 2 }, res);
    expect(body(res)).toEqual({ code: 'invalid_body', message: 'invalid fields: extra, more' });
  });

  it('deduplicates repeated names', () => {
    const res = fakeRes();
    parseBody(
      z
        .object({ n: z.string() })
        .refine(() => false)
        .and(z.object({ n: z.number() })),
      { n: 'x' },
      res,
    );
    expect(body(res)).toEqual({ code: 'invalid_body', message: 'invalid fields: n' });
  });

  it('falls back to body for a root-level error', () => {
    const res = fakeRes();
    parseBody(schema, 'nope', res);
    expect(body(res)).toEqual({ code: 'invalid_body', message: 'invalid fields: body' });
  });
});

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ULID_KEY = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const shapes = z.object({
  u: z.union([z.string(), z.number()]).optional(),
  d: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), x: z.string() }),
      z.object({ kind: z.literal('b'), y: z.number() }),
    ])
    .optional(),
  r: z.record(z.string().regex(ULID_RE), z.enum(['read', 'write'])).optional(),
  e: z.enum(['x', 'y']).optional(),
});

describe('parseBody names the same fields as under zod 3', () => {
  it.each([
    [{ u: true }, 'u'],
    [{ d: { kind: 'c' } }, 'd, kind'],
    [{ d: {} }, 'd, kind'],
    [{ d: { kind: 'b', y: 'no' } }, 'd, y'],
    [{ d: 5 }, 'd'],
    [{ r: { bad: 'read' } }, 'r, bad'],
    [{ r: { bad: 'x' } }, 'r, bad'],
    [{ r: { [ULID_KEY]: 'x' } }, `r, ${ULID_KEY}`],
    [{ r: [] }, 'r'],
    [{ e: 'z' }, 'e'],
  ])('%j names %s', (input, detail) => {
    const res = fakeRes();
    expect(parseBody(shapes, input, res)).toBeUndefined();
    expect(body(res)).toEqual({ code: 'invalid_body', message: `invalid fields: ${detail}` });
  });

  it('names unknown keys and a refinement on a strict object', () => {
    const strict = z
      .object({ a: z.string() })
      .strict()
      .refine((v) => v.a !== 'no', { error: 'R', path: ['a'] });
    const res = fakeRes();
    parseBody(strict, { a: 'no', z: 1 }, res);
    expect(body(res)).toEqual({ code: 'invalid_body', message: 'invalid fields: z, a' });
  });

  it('names an oversized list before its items', () => {
    const list = z.object({ l: z.array(z.object({}).strict()).check(zod3MaxItems(1)) });
    const res = fakeRes();
    parseBody(list, { l: [{ x: 1 }, {}] }, res);
    expect(body(res)).toEqual({ code: 'invalid_body', message: 'invalid fields: l, x' });
  });
});

const QUIET = 'quiet bounds go together';
const minute = z.number().int().min(0).max(59).nullable();
const prefs = z.object({ start: minute, end: minute, n: z.number().int().min(10) }).strict();
const together = z
  .object({ start: z.unknown().optional(), end: z.unknown().optional() })
  .superRefine((v, ctx) => {
    if ((v.start === null) !== (v.end === null)) {
      ctx.addIssue({ code: 'custom', path: ['start'], message: QUIET });
    }
  });
const fieldsOf = (raw: unknown): unknown => {
  const parsed = safeParseZod3Refined(prefs, together, raw);
  return parsed.success
    ? parsed.data
    : (invalidBody(parsed.error).body as { fields: unknown }).fields;
};

describe('safeParseZod3Refined runs the refinement when zod 3 did', () => {
  it('returns the data when both pass', () => {
    expect(fieldsOf({ start: 1, end: 2, n: 10 })).toEqual({ start: 1, end: 2, n: 10 });
  });

  it('fails on the refinement alone', () => {
    expect(fieldsOf({ start: 1, end: null, n: 10 })).toEqual({ start: [QUIET] });
  });

  it('still runs after a failed .int() (zod 4 alone would skip it)', () => {
    const fields = fieldsOf({ start: 1, end: null, n: 10.5 }) as Record<string, string[]>;
    expect(Object.keys(fields)).toEqual(['n', 'start']);
    expect(fields['start']).toEqual([QUIET]);
  });

  it('still runs after failed bounds and unknown keys', () => {
    const fields = fieldsOf({ start: 99, end: null, n: 1, extra: 1 }) as Record<string, string[]>;
    expect(Object.keys(fields)).toEqual(['start', 'n', 'body']);
    expect(fields['start']?.at(-1)).toBe(QUIET);
  });

  it('is skipped after a type mismatch, as in zod 3', () => {
    expect(Object.keys(fieldsOf({ start: 'a', end: null, n: 10 }) as object)).toEqual(['start']);
    expect(Object.keys(fieldsOf({ start: 1, end: null }) as object)).toEqual(['n']);
    expect(Object.keys(fieldsOf('nope') as object)).toEqual(['body']);
  });
});

const alwaysFails = z.object({ s: z.unknown() }).superRefine((_v, ctx) => {
  ctx.addIssue({ code: 'custom', path: ['s'], message: 'refined' });
});
const pathsOf = (base: z.ZodType, raw: unknown): unknown[] => {
  const parsed = safeParseZod3Refined(base, alwaysFails, raw);
  return parsed.success ? [] : parsed.error.issues.map((i) => i.path);
};

describe('safeParseZod3Refined skips the refinement after bad values, as zod 3 did', () => {
  it.each([
    ['enum', z.object({ e: z.enum(['a']), s: z.number() }), { e: 'b', s: 1 }],
    ['literal', z.object({ e: z.literal('a'), s: z.number() }), { e: 'b', s: 1 }],
    [
      'union',
      z.object({ e: z.union([z.literal('a'), z.literal('c')]), s: z.number() }),
      { e: 'b', s: 1 },
    ],
  ])('%s: only the base issue is reported', (_name, base, raw) => {
    expect(pathsOf(base, raw)).toEqual([['e']]);
  });

  it('runs the refinement when the base passes', () => {
    expect(pathsOf(z.object({ e: z.enum(['a']), s: z.number() }), { e: 'a', s: 1 })).toEqual([
      ['s'],
    ]);
  });
});

describe('rooms invalidBody', () => {
  it('names agent_ids and lead_agent_id for too many members and an outside lead', () => {
    const agent_ids = Array.from({ length: ROOM_MAX_AGENTS + 1 }, (_, i) => `A${i}`);
    const parsed = CreateRoom.safeParse({ title: 't', agent_ids, lead_agent_id: 'X' });
    expect(parsed.success).toBe(false);
    const { fields } = invalidBody(parsed.error as z.ZodError).body as { fields: object };
    expect(Object.keys(fields)).toEqual(['agent_ids', 'lead_agent_id']);
  });

  it('names an oversized list before its bad items, as zod 3 did', () => {
    const agent_ids = Array.from({ length: ROOM_MAX_AGENTS + 1 }, () => '');
    const parsed = CreateRoom.safeParse({ title: 't', agent_ids });
    expect(parsed.success).toBe(false);
    const { fields } = invalidBody(parsed.error as z.ZodError).body as { fields: object };
    expect(Object.keys(fields)).toEqual([
      'agent_ids',
      ...agent_ids.map((_, i) => `agent_ids.${i}`),
    ]);
  });
});

describe('rooms invalidField', () => {
  it('keeps the custom code path and message', () => {
    expect(invalidField('title', 'too long').body).toEqual({
      code: 'invalid_argument',
      message: 'invalid fields: title',
      fields: { title: ['too long'] },
    });
  });
});

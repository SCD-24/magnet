import type { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parseBody } from './validation.js';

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

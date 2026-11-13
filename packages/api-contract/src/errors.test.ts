import { describe, expect, it } from 'vitest';
import { ApiErrorBody, Zod3Datetime, Zod3DatetimeOffset, Zod3Url } from './errors.js';

describe('ApiErrorBody', () => {
  it('accepts code and message', () => {
    expect(ApiErrorBody.safeParse({ code: 'not_found', message: 'not found' }).success).toBe(true);
  });

  it('keeps extra detail fields', () => {
    const res = ApiErrorBody.parse({ code: 'invalid_body', message: 'x', fields: {} });
    expect(res).toHaveProperty('fields');
  });

  it('rejects the legacy shape, bad codes and missing message', () => {
    expect(ApiErrorBody.safeParse({ error: 'not_found' }).success).toBe(false);
    expect(ApiErrorBody.safeParse({ code: 'NotFound', message: 'x' }).success).toBe(false);
    expect(ApiErrorBody.safeParse({ code: 'not_found' }).success).toBe(false);
  });
});

/** The single issue message of a failed parse, or undefined when it parsed. */
const messageOf = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.success ? undefined : r.error?.issues.map((i) => i.message).join('; ');

describe('zod 3 string formats', () => {
  it('Zod3Datetime accepts what zod 3 datetime() did, including minutes without seconds', () => {
    for (const ok of ['2020-01-01T00:00:00Z', '2020-01-01T00:00Z', '2020-02-29T23:59:59.123456Z']) {
      expect(Zod3Datetime.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of ['2020-01-01T00:00:00+02:00', '2021-02-29T00:00:00Z', '2020-01-01T24:00Z']) {
      expect(messageOf(Zod3Datetime.safeParse(bad)), bad).toBe('Invalid datetime');
    }
  });

  it('Zod3DatetimeOffset accepts zod 3 offsets: +HHMM and any two-digit hour or minute', () => {
    for (const ok of [
      '2020-01-01T00:00:00Z',
      '2020-01-01T00:00+02:00',
      '2020-01-01T00:00:00+0200',
      '2020-01-01T00:00:00+24:00',
      '2020-01-01T00:00:00.5-02:60',
    ]) {
      expect(Zod3DatetimeOffset.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of ['2020-01-01T00:00:00', '2020-01-01T00:00:00+02', '2020-01-01 00:00:00Z']) {
      expect(messageOf(Zod3DatetimeOffset.safeParse(bad)), bad).toBe('Invalid datetime');
    }
  });

  it('Zod3Url accepts what new URL() parses and returns the value untrimmed', () => {
    for (const ok of ['https://example.com', 'postgres://u:p@db:5432/app', ' https://x.com\t']) {
      expect(Zod3Url.parse(ok)).toBe(ok);
    }
    for (const bad of ['example.com', '', 'https://', '\u00a0https://x.com']) {
      expect(messageOf(Zod3Url.safeParse(bad)), bad).toBe('Invalid url');
    }
  });
});

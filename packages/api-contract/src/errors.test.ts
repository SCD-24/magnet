import { describe, expect, it } from 'vitest';
import { ApiErrorBody } from './errors.js';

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

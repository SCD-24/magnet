import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { parseAndValidate, parseSchemaJson, validateRiskClasses } from './tool-schema.js';

describe('parseSchemaJson', () => {
  it('parses bytes and strings', () => {
    expect(parseSchemaJson(new TextEncoder().encode('{"a":1}'))).toEqual({ a: 1 });
    expect(parseSchemaJson('{"actions":["x"]}')).toEqual({ actions: ['x'] });
  });

  it.each(['nope', '[]', '"s"', '{"actions":[1]}'])('rejects %s', (t) => {
    expect(() => parseSchemaJson(t)).toThrow(ConnectError);
  });
});

describe('validateRiskClasses', () => {
  const schema = { actions: ['fetch', 'send'] };

  it('accepts exact coverage', () => {
    expect(validateRiskClasses(schema, { fetch: 'read', send: 'spend' })).toEqual([]);
  });

  it('reports missing, extra and invalid classes', () => {
    const p = validateRiskClasses(schema, { fetch: 'bogus', extra: 'read' });
    expect(p).toEqual([
      'invalid risk class for fetch',
      'missing risk class for send',
      'unknown action: extra',
    ]);
  });

  it('requires non-empty classes and sane action names', () => {
    expect(validateRiskClasses({}, {})).toEqual(['risk_classes must not be empty']);
    expect(validateRiskClasses({}, { 'a:b': 'read' })).toEqual(['invalid action name: a:b']);
  });

  it('rejects inherited property names as classes', () => {
    expect(validateRiskClasses({}, { x: 'constructor' })).toEqual(['invalid risk class for x']);
  });

  it('validates per-action definitions in an actions map', () => {
    const ok = { actions: { a: { description: 'd', input_schema: { type: 'object' } } } };
    expect(validateRiskClasses(ok, { a: 'read' })).toEqual([]);
    const bad = { actions: { a: { description: 1, input_schema: { type: 'string' } }, b: 'x' } };
    expect(validateRiskClasses(bad, { a: 'read', b: 'read' })).toEqual([
      'description for a must be a string',
      "input_schema for a must be a JSON object with type 'object'",
      'action definition for b must be an object',
    ]);
    expect(validateRiskClasses(ok, { a: 'read', z: 'read' })).toEqual(['unknown action: z']);
  });
});

describe('destination_arg and max_redirects', () => {
  const input = {
    type: 'object',
    properties: { url: { type: 'string' }, n: { type: 'integer' } },
    required: ['url'],
  };
  const check = (over: Record<string, unknown>, schema: unknown = input): string[] =>
    validateRiskClasses({ actions: { a: { input_schema: schema, ...over } } }, { a: 'read' });

  it('accepts a required string property and 0-3 redirects', () => {
    expect(check({ destination_arg: 'url', max_redirects: 0 })).toEqual([]);
    expect(check({ destination_arg: 'url', max_redirects: 3 })).toEqual([]);
    expect(check({})).toEqual([]);
  });

  it.each([
    [{ destination_arg: 'missing' }, input],
    [{ destination_arg: 'n' }, input],
    [{ destination_arg: 'url' }, { ...input, required: [] }],
    [{ destination_arg: 'url' }, { type: 'object' }],
    [{ destination_arg: 'constructor' }, input],
    [{ destination_arg: 5 }, input],
    [{ destination_arg: '' }, input],
  ])('rejects destination_arg %j', (over, schema) => {
    expect(check(over, schema)).toHaveLength(1);
  });

  it('rejects destination_arg when the action has no input_schema', () => {
    const p = validateRiskClasses({ actions: { a: { destination_arg: 'url' } } }, { a: 'read' });
    expect(p).toHaveLength(1);
  });

  it.each([-1, 4, 1.5, '2', null])('rejects max_redirects %j', (v) => {
    expect(check({ max_redirects: v })).toEqual([
      'max_redirects for a must be an integer between 0 and 3',
    ]);
  });
});

describe('parseAndValidate', () => {
  it('throws InvalidArgument on problems', () => {
    try {
      parseAndValidate('{}', { x: 'nope' });
      expect.unreachable();
    } catch (e) {
      expect(ConnectError.from(e).code).toBe(Code.InvalidArgument);
    }
    expect(parseAndValidate('{}', { x: 'read' })).toEqual({});
  });
});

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

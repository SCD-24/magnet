import { describe, expect, it } from 'vitest';
import { parseProposeArgs } from './propose.js';

const BASE = [
  '--task',
  't1',
  '--agent',
  'a1',
  '--definition-version',
  'v1',
  '--tool-ref',
  'http.get',
  '--destination',
  'example.com',
  '--credential',
  'h1',
  '--args',
  '{"x":1}',
];

describe('parseProposeArgs', () => {
  it('parses all flags and uses the generated request id', () => {
    expect(parseProposeArgs(BASE, () => 'GEN')).toEqual({
      requestId: 'GEN',
      taskId: 't1',
      agentId: 'a1',
      definitionVersion: 'v1',
      toolRef: 'http.get',
      arguments: { x: 1 },
      destination: 'example.com',
      credentialHandle: 'h1',
    });
  });

  it('prefers an explicit --request-id', () => {
    const input = parseProposeArgs([...BASE, '--request-id', 'REQ'], () => 'GEN');
    expect(input.requestId).toBe('REQ');
  });

  it('names a missing required flag', () => {
    const argv = BASE.slice(2);
    expect(() => parseProposeArgs(argv, () => 'GEN')).toThrow('--task');
  });

  it('rejects invalid JSON args', () => {
    const argv = [...BASE.slice(0, -1), '{nope'];
    expect(() => parseProposeArgs(argv, () => 'GEN')).toThrow('--args');
  });
});

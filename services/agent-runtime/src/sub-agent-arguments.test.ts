import { canonicalize } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { guardArguments } from './sub-agent.js';

const call = {
  name: 'scout',
  brief: 'secret brief',
  tools: [
    { tool_id: 'web', actions: ['search', 'read'] },
    { tool_id: 'files', actions: ['read'] },
  ],
  skills: ['s2', 's1'],
};

describe('spawn Guard arguments', () => {
  it('are canonical JSON: a granted tool has its keys in code-point order', () => {
    const sent = new TextDecoder().decode(guardArguments(call));
    // The Guard refuses arguments that are not canonical byte for byte ("actions" < "tool_id").
    expect(sent).toContain(
      '"tools":[{"actions":["read"],"tool_id":"files"},{"actions":["read","search"],"tool_id":"web"}]',
    );
    expect(sent).toBe(new TextDecoder().decode(canonicalize(JSON.parse(sent))));
  });

  it('carry hashes of the brief and the name, never their text', () => {
    const sent = new TextDecoder().decode(guardArguments(call));
    expect(sent).not.toContain('secret brief');
    expect(sent).not.toContain('scout');
  });
});

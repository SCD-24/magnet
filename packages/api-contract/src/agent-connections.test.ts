import { describe, expect, it } from 'vitest';
import { PutAgentConnectionRequest, PutAgentConnectionResponse } from './index.js';

describe('agent connection contract', () => {
  it('accepts an empty body (read-only) and write true or false', () => {
    for (const b of [{}, { write: true }, { write: false }]) {
      expect(PutAgentConnectionRequest.safeParse(b).success).toBe(true);
    }
  });

  it('rejects a non-boolean write and unknown keys', () => {
    for (const b of [{ write: 'yes' }, { write: 1 }, { extra: 1 }]) {
      expect(PutAgentConnectionRequest.safeParse(b).success).toBe(false);
    }
  });

  it('accepts a response', () => {
    const res = {
      agent_id: 'a',
      connection_id: 'c',
      write: false,
      version: 2,
      tools: [{ tool_id: 't', version: 1, actions: ['call'] }],
      replaced_connection_ids: [],
    };
    expect(PutAgentConnectionResponse.safeParse(res).success).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { parsePinned } from './mcp-store.js';
import type { Pinned } from './mcp-store.js';

const CREDENTIAL_HANDLE = 'cred-1';

/** The row as Postgres hands it back: JSON.stringify drops an undefined inputSchema key. */
function stored(pinned: Pinned): unknown {
  return JSON.parse(JSON.stringify(pinned));
}

describe('parsePinned', () => {
  it('keeps every tool when a stored tool has no inputSchema, defaulting it to {}', () => {
    const row = stored({
      credentialHandle: CREDENTIAL_HANDLE,
      tools: [
        { name: 'a', description: 'no schema', inputSchema: undefined },
        { name: 'b', description: 'with schema', inputSchema: { type: 'object' } },
      ],
      pending: {
        schemaHash: 'h1',
        tools: [{ name: 'c', description: 'pending, no schema', inputSchema: undefined }],
      },
    });
    expect(row).toEqual({
      credentialHandle: CREDENTIAL_HANDLE,
      tools: [
        { name: 'a', description: 'no schema' },
        { name: 'b', description: 'with schema', inputSchema: { type: 'object' } },
      ],
      pending: { schemaHash: 'h1', tools: [{ name: 'c', description: 'pending, no schema' }] },
    });
    expect(parsePinned(row)).toEqual({
      credentialHandle: CREDENTIAL_HANDLE,
      tools: [
        { name: 'a', description: 'no schema', inputSchema: {} },
        { name: 'b', description: 'with schema', inputSchema: { type: 'object' } },
      ],
      pending: {
        schemaHash: 'h1',
        tools: [{ name: 'c', description: 'pending, no schema', inputSchema: {} }],
      },
    });
  });

  it('yields an empty pin for corrupt data', () => {
    expect(parsePinned({ tools: 'x' })).toEqual({ credentialHandle: '', tools: [] });
  });
});

import { describe, expect, it } from 'vitest';
import { ApproveChangesRequest, ConnectionChangesResponse } from './connectors.js';

const HASH = 'a1b2c3d4e5f60718';

describe('connection change schemas', () => {
  const change = {
    ...{ name: 'lookup', kind: 'schema_changed', old_description: 'a', new_description: 'b' },
    ...{ old_schema_hash: 'aa', new_schema_hash: 'bb', proposed_class: 'spend', paused: true },
  };
  const body = { server_id: 'S1', schema_hash: HASH, changes: [change] };

  it('parse the pending change and reject an unknown kind or extra field', () => {
    expect(ConnectionChangesResponse.parse(body)).toEqual(body);
    const bad = { ...body, changes: [{ ...change, kind: 'other' }] };
    expect(ConnectionChangesResponse.safeParse(bad).success).toBe(false);
    expect(ConnectionChangesResponse.safeParse({ ...body, extra: 1 }).success).toBe(false);
  });

  it('require a hex schema hash and known risk classes to approve', () => {
    const ok = { expected_schema_hash: HASH, risk_classes: { 'lookup:call': 'read' } };
    expect(ApproveChangesRequest.parse(ok)).toEqual(ok);
    expect(ApproveChangesRequest.safeParse({ ...ok, expected_schema_hash: 'zz' }).success).toBe(
      false,
    );
    expect(ApproveChangesRequest.safeParse({ ...ok, risk_classes: { x: 'nope' } }).success).toBe(
      false,
    );
  });
});

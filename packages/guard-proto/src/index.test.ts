import { describe, expect, it } from 'vitest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  ActionBatchSchema,
  ActionKind,
  ActionRequestSchema,
  AgentAdmin,
  GetToolRisksRequestSchema,
  McpIntrospection,
  Outcome,
  ToolAdmin,
} from './index.js';

describe('guard.v1', () => {
  it('round-trips an ActionRequest', () => {
    const msg = create(ActionRequestSchema, {
      requestId: 'r1',
      kind: ActionKind.TOOL_CALL,
      arguments: new Uint8Array([1, 2]),
      taint: ['web'],
    });
    const out = fromBinary(ActionRequestSchema, toBinary(ActionRequestSchema, msg));
    expect(out.requestId).toBe('r1');
    expect(out.kind).toBe(ActionKind.TOOL_CALL);
    expect(out.taint).toEqual(['web']);
  });

  it('defines enum values', () => {
    expect(ActionKind.UNSPECIFIED).toBe(0);
    expect(Outcome.ALLOW).toBe(1);
    expect(Outcome.EXPIRED).toBe(5);
  });

  it('exports the batch messages', () => {
    expect(GetToolRisksRequestSchema.typeName).toBe('guard.v1.GetToolRisksRequest');
    expect(ActionBatchSchema.typeName).toBe('guard.v1.ActionBatch');
  });
});

describe('registry.v1', () => {
  it('exports the admin services', () => {
    expect(AgentAdmin.typeName).toBe('registry.v1.AgentAdmin');
    expect(ToolAdmin.typeName).toBe('registry.v1.ToolAdmin');
    expect(McpIntrospection.typeName).toBe('registry.v1.McpIntrospection');
  });
});

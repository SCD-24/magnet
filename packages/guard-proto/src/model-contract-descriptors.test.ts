import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';
import { SetAgentModelRequestSchema } from './gen/registry/v1/agent_admin_pb.js';
import {
  ListModelsResponseSchema,
  ModelOptionSchema,
  ModelPricingSchema,
} from './gen/platform/v1/model_pb.js';

describe('model contract descriptors', () => {
  it('round-trips ModelOption context_length and pricing', () => {
    const option = create(ModelOptionSchema, {
      provider: 'openai',
      model: 'gpt-4o',
      contextLength: 128000,
      pricing: create(ModelPricingSchema, { inputPerMillion: 2.5, outputPerMillion: 10 }),
    });
    const back = fromBinary(ModelOptionSchema, toBinary(ModelOptionSchema, option));
    expect(back.contextLength).toBe(128000);
    expect(back.pricing?.inputPerMillion).toBe(2.5);
    expect(back.pricing?.outputPerMillion).toBe(10);
    expect(back.defaultFor).toEqual([]);
  });

  it('round-trips ListModelsResponse.degraded', () => {
    const res = create(ListModelsResponseSchema, { degraded: true });
    expect(
      fromBinary(ListModelsResponseSchema, toBinary(ListModelsResponseSchema, res)).degraded,
    ).toBe(true);
  });

  it('round-trips SetAgentModelRequest.acknowledge', () => {
    const req = create(SetAgentModelRequestSchema, { expectedVersion: 3, acknowledge: true });
    const back = fromBinary(SetAgentModelRequestSchema, toBinary(SetAgentModelRequestSchema, req));
    expect(back.acknowledge).toBe(true);
    expect(back.expectedVersion).toBe(3);
  });
});

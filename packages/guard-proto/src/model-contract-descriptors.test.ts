import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';
import { SetAgentModelRequestSchema } from './gen/registry/v1/agent_admin_pb.js';
import {
  EmbeddingModelOptionSchema,
  ListEmbeddingModelsResponseSchema,
  ListModelsResponseSchema,
  ModelGateway,
  ModelOptionSchema,
  ModelPricingSchema,
  ModelResolveStatus,
  ModelSource,
  ResolveModelResponseSchema,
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

  it('round-trips ResolveModelResponse source and status', () => {
    const res = create(ResolveModelResponseSchema, {
      provider: 'openai',
      model: 'gpt-4o',
      source: ModelSource.AGENT_OVERRIDE,
      status: ModelResolveStatus.PROVIDER_NEEDS_REAUTH,
    });
    const back = fromBinary(ResolveModelResponseSchema, toBinary(ResolveModelResponseSchema, res));
    expect(back.source).toBe(ModelSource.AGENT_OVERRIDE);
    expect(back.status).toBe(ModelResolveStatus.PROVIDER_NEEDS_REAUTH);
    expect(create(ResolveModelResponseSchema).status).toBe(ModelResolveStatus.UNSPECIFIED);
  });

  it('round-trips SetAgentModelRequest.acknowledge', () => {
    const req = create(SetAgentModelRequestSchema, { expectedVersion: 3, acknowledge: true });
    const back = fromBinary(SetAgentModelRequestSchema, toBinary(SetAgentModelRequestSchema, req));
    expect(back.acknowledge).toBe(true);
    expect(back.expectedVersion).toBe(3);
  });

  it('exposes ModelGateway.listEmbeddingModels and round-trips EmbeddingModelOption', () => {
    expect(ModelGateway.method.listEmbeddingModels).toBeDefined();
    const res = create(ListEmbeddingModelsResponseSchema, {
      models: [
        create(EmbeddingModelOptionSchema, {
          provider: 'openai',
          model: 'text-embedding-3-small',
          displayName: 'text-embedding-3-small',
          contextLength: 8191,
          pricing: create(ModelPricingSchema, { inputPerMillion: 0.02, outputPerMillion: 0 }),
        }),
      ],
      degraded: true,
    });
    const back = fromBinary(
      ListEmbeddingModelsResponseSchema,
      toBinary(ListEmbeddingModelsResponseSchema, res),
    );
    expect(back.degraded).toBe(true);
    expect(back.models).toHaveLength(1);
    expect(back.models[0]?.model).toBe('text-embedding-3-small');
    expect(back.models[0]?.contextLength).toBe(8191);
    expect(back.models[0]?.pricing?.inputPerMillion).toBe(0.02);
  });
});

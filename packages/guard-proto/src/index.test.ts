import { describe, expect, it } from 'vitest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  ActionBatchSchema,
  ActionKind,
  AgentPrincipalSchema,
  ActionRequestSchema,
  AgentAdmin,
  ListAgentApprovalsRequestSchema,
  ListAgentApprovalsResponseSchema,
  ChannelLinks,
  DecideChannelApprovalRequestSchema,
  PolicyGuard,
  GetToolRisksRequestSchema,
  ContentBlockSchema,
  Embeddings,
  DescribeToolsRequestSchema,
  GenerateRequestSchema,
  GenerateResponseSchema,
  KnowledgeAdmin,
  ListModelsResponseSchema,
  ModelGateway,
  Outcome,
  ToolAdmin,
  TaskClass,
  ToolCatalog,
  Computer,
  EnsureRunningRequestSchema,
  GetStatusResponseSchema,
  RestorePath,
  Retrieval,
  VmKind,
  VmState,
  RoomSchema,
  RoomMemberSchema,
  WakePolicy,
  EntrySchema,
  EntryService,
  DelegatedIdentity,
  CountEntriesRequestSchema,
  SelectorSchema,
  SPIFFEIDSchema,
  ConnectionCredentials,
  ConnectionDeleteCredentialRequestSchema,
  ConnectionPutApiKeyRequestSchema,
} from './index.js';
import { AgentSchema as PlatformAgentSchema } from './gen/platform/v1/registry_pb.js';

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

  it('carries can_delegate_to as AgentPrincipal field 5', () => {
    const field = AgentPrincipalSchema.fields.find((f) => f.name === 'can_delegate_to');
    expect(field?.number).toBe(5);
    const msg = create(AgentPrincipalSchema, { agentId: 'a1', canDelegateTo: ['a2', 'a3'] });
    const out = fromBinary(AgentPrincipalSchema, toBinary(AgentPrincipalSchema, msg));
    expect(out.canDelegateTo).toEqual(['a2', 'a3']);
  });
});

describe('registry.v1', () => {
  it('exports the admin services', () => {
    expect(AgentAdmin.typeName).toBe('registry.v1.AgentAdmin');
    expect(ToolAdmin.typeName).toBe('registry.v1.ToolAdmin');
    expect(ToolCatalog.typeName).toBe('registry.v1.ToolCatalog');
  });

  it('round-trips a DescribeToolsRequest', () => {
    const msg = create(DescribeToolsRequestSchema, {
      userId: 'u1',
      refs: [{ toolId: 't1', version: 2, actions: ['send'] }],
    });
    const out = fromBinary(DescribeToolsRequestSchema, toBinary(DescribeToolsRequestSchema, msg));
    expect(out.refs[0]?.actions).toEqual(['send']);
    expect(out.refs[0]?.version).toBe(2);
  });
});

describe('platform.v1 tool use', () => {
  it('round-trips tools and content blocks', () => {
    const req = create(GenerateRequestSchema, {
      tools: [{ name: 'mail__send', description: 'd', inputSchemaJson: '{}' }],
      messages: [
        {
          blocks: [
            {
              block: { case: 'toolUse', value: { id: 'tu1', name: 'mail__send', inputJson: '{}' } },
            },
          ],
        },
      ],
    });
    const out = fromBinary(GenerateRequestSchema, toBinary(GenerateRequestSchema, req));
    expect(out.tools[0]?.name).toBe('mail__send');
    expect(out.messages[0]?.blocks[0]?.block.case).toBe('toolUse');
  });

  it('carries stop_reason and blocks on GenerateResponse', () => {
    const res = create(GenerateResponseSchema, {
      stopReason: 'tool_use',
      blocks: [create(ContentBlockSchema, { block: { case: 'text', value: 'hi' } })],
    });
    const out = fromBinary(GenerateResponseSchema, toBinary(GenerateResponseSchema, res));
    expect(out.stopReason).toBe('tool_use');
    expect(out.blocks).toHaveLength(1);
  });

  it('round-trips provider, model and context on GenerateRequest', () => {
    const req = create(GenerateRequestSchema, {
      provider: 'openrouter',
      model: 'meta-llama/llama-3.1-8b:free',
      context: 'facts',
    });
    const out = fromBinary(GenerateRequestSchema, toBinary(GenerateRequestSchema, req));
    expect(out.provider).toBe('openrouter');
    expect(out.model).toBe('meta-llama/llama-3.1-8b:free');
    expect(out.context).toBe('facts');
  });

  it('round-trips cache tokens and provider on GenerateResponse', () => {
    const res = create(GenerateResponseSchema, {
      cacheReadTokens: 5,
      cacheWriteTokens: 6,
      provider: 'openai',
    });
    const out = fromBinary(GenerateResponseSchema, toBinary(GenerateResponseSchema, res));
    expect(out.cacheReadTokens).toBe(5);
    expect(out.cacheWriteTokens).toBe(6);
    expect(out.provider).toBe('openai');
  });

  it('round-trips ListModelsResponse and exposes ModelGateway.listModels', () => {
    expect(ModelGateway.method.listModels).toBeDefined();
    expect(Retrieval.method.search).toBeDefined();
    expect(Embeddings.method.embed).toBeDefined();
    expect(KnowledgeAdmin.method.createPin).toBeDefined();
    const res = create(ListModelsResponseSchema, {
      models: [
        {
          provider: 'openrouter',
          model: 'meta-llama/llama-3.1-8b:free',
          displayName: 'meta-llama/llama-3.1-8b:free',
          defaultFor: [TaskClass.COORDINATOR, TaskClass.TRIAGE],
        },
      ],
    });
    const out = fromBinary(ListModelsResponseSchema, toBinary(ListModelsResponseSchema, res));
    expect(out.models[0]?.provider).toBe('openrouter');
    expect(out.models[0]?.model).toBe('meta-llama/llama-3.1-8b:free');
    expect(out.models[0]?.defaultFor).toEqual([TaskClass.COORDINATOR, TaskClass.TRIAGE]);
  });

  it('carries modelProvider and modelId on the platform Agent', () => {
    const agent = create(PlatformAgentSchema, { modelProvider: 'openai', modelId: 'gpt-5' });
    const out = fromBinary(PlatformAgentSchema, toBinary(PlatformAgentSchema, agent));
    expect(out.modelProvider).toBe('openai');
    expect(out.modelId).toBe('gpt-5');
  });

  it('adds tools to the platform Agent', () => {
    const agent = create(PlatformAgentSchema, {
      tools: [{ toolId: 't', version: 1, actions: ['a'] }],
    });
    expect(agent.tools[0]?.toolId).toBe('t');
  });
});

describe('channel contracts', () => {
  it('exposes the ChannelLinks service', () => {
    expect(ChannelLinks.typeName).toBe('registry.v1.ChannelLinks');
    expect(ChannelLinks.method.resolveChannelSender).toBeDefined();
    expect(ChannelLinks.method.getNotificationRoute).toBeDefined();
  });

  it('round-trips a DecideChannelApprovalRequest', () => {
    expect(PolicyGuard.method.decideChannelApproval).toBeDefined();
    const msg = create(DecideChannelApprovalRequestSchema, {
      userId: 'u1',
      channelKind: 'slack',
      approvalCode: 'ABC123',
      approve: true,
    });
    const bin = toBinary(DecideChannelApprovalRequestSchema, msg);
    const out = fromBinary(DecideChannelApprovalRequestSchema, bin);
    expect(out.approvalCode).toBe('ABC123');
    expect(out.approvalId).toBeUndefined();
  });

  it('round-trips ListAgentApprovals messages', () => {
    expect(PolicyGuard.method.listAgentApprovals).toBeDefined();
    const req = create(ListAgentApprovalsRequestSchema, {
      agentId: 'a1',
      status: 'pending',
      pageToken: 't',
      pageSize: 25,
      userOidcToken: 'tok',
    });
    const outReq = fromBinary(
      ListAgentApprovalsRequestSchema,
      toBinary(ListAgentApprovalsRequestSchema, req),
    );
    expect(outReq.pageSize).toBe(25);
    expect(outReq.status).toBe('pending');

    const res = create(ListAgentApprovalsResponseSchema, {
      approvals: [
        {
          id: 'ap1',
          agentId: 'a1',
          toolRef: 'mail@1:send',
          status: 'pending',
          expiresAt: { seconds: 1700000000n, nanos: 0 },
        },
      ],
      nextPageToken: 'ap1',
    });
    const outRes = fromBinary(
      ListAgentApprovalsResponseSchema,
      toBinary(ListAgentApprovalsResponseSchema, res),
    );
    expect(outRes.approvals[0]?.id).toBe('ap1');
    expect(outRes.approvals[0]?.expiresAt?.seconds).toBe(1700000000n);
    expect(outRes.approvals[0]?.decidedAt).toBeUndefined();
    expect(outRes.nextPageToken).toBe('ap1');
  });
});

describe('computer.v1', () => {
  it('exposes the lifecycle service', () => {
    expect(Computer.typeName).toBe('computer.v1.Computer');
    expect(Computer.method.ensureRunning).toBeDefined();
    expect(Computer.method.getStatus).toBeDefined();
    expect(Computer.method.sleep).toBeDefined();
    expect(Computer.method.reset).toBeDefined();
    expect(Computer.method.openStream.methodKind).toBe('bidi_streaming');
  });

  it('defines the VM states', () => {
    expect(VmState.UNSPECIFIED).toBe(0);
    expect(VmState.STARTING).toBe(1);
    expect(VmState.FAILED).toBe(6);
    expect(VmKind.ISOLATED).toBe(2);
    expect(RestorePath.COLD).toBe(4);
  });

  it('round-trips EnsureRunning and GetStatus messages', () => {
    const req = create(EnsureRunningRequestSchema, {
      userId: 'u1',
      agentId: 'a1',
    });
    const outReq = fromBinary(
      EnsureRunningRequestSchema,
      toBinary(EnsureRunningRequestSchema, req),
    );
    expect(outReq.agentId).toBe('a1');
    expect(outReq.userId).toBe('u1');

    const res = create(GetStatusResponseSchema, {
      vmId: 'v1',
      state: VmState.HIBERNATED,
      version: 7,
      restorePath: RestorePath.RESTORE,
      etaSeconds: 15,
    });
    const outRes = fromBinary(GetStatusResponseSchema, toBinary(GetStatusResponseSchema, res));
    expect(outRes.state).toBe(VmState.HIBERNATED);
    expect(outRes.version).toBe(7);
    expect(outRes.etaSeconds).toBe(15);
    expect(outRes.sharedEnabled).toBe(false);
  });
});

describe('runtime.v1 rooms', () => {
  it('round-trips a Room and a RoomMember', () => {
    const room = create(RoomSchema, {
      id: 'r1',
      userId: 'u1',
      title: 'Plan',
      leadAgentId: 'a1',
      version: 1,
    });
    const outRoom = fromBinary(RoomSchema, toBinary(RoomSchema, room));
    expect(outRoom.id).toBe('r1');
    expect(outRoom.leadAgentId).toBe('a1');
    expect(outRoom.archivedAt).toBe('');

    const member = create(RoomMemberSchema, { roomId: 'r1', agentId: 'a1', wake: WakePolicy.ALL });
    const outMember = fromBinary(RoomMemberSchema, toBinary(RoomMemberSchema, member));
    expect(outMember.wake).toBe(WakePolicy.ALL);
    expect(WakePolicy.UNSPECIFIED).toBe(0);
    expect(RoomSchema.typeName).toBe('runtime.v1.Room');
  });
});

describe('spire.api', () => {
  it('round-trips a SPIRE Entry', () => {
    const entry = create(EntrySchema, {
      id: 'e1',
      spiffeId: create(SPIFFEIDSchema, { trustDomain: 'example.org', path: '/ns/a' }),
      selectors: [create(SelectorSchema, { type: 'k8s', value: 'ns:a' })],
      x509SvidTtl: 3600,
    });
    const out = fromBinary(EntrySchema, toBinary(EntrySchema, entry));
    expect(out.id).toBe('e1');
    expect(out.spiffeId?.path).toBe('/ns/a');
    expect(out.selectors[0]?.type).toBe('k8s');
    expect(out.x509SvidTtl).toBe(3600);
    expect(EntrySchema.typeName).toBe('spire.api.types.Entry');
  });

  it('exposes the Entry and DelegatedIdentity service descriptors', () => {
    expect(EntryService.typeName).toBe('spire.api.server.entry.v1.Entry');
    expect(EntryService.method.countEntries.input).toBe(CountEntriesRequestSchema);
    expect(DelegatedIdentity.typeName).toBe(
      'spire.api.agent.delegatedidentity.v1.DelegatedIdentity',
    );
    expect(DelegatedIdentity.method.subscribeToX509SVIDs.methodKind).toBe('server_streaming');
  });
});

describe('oauth.v1 connection credentials', () => {
  it('exposes the PutApiKey and DeleteCredential methods', () => {
    expect(ConnectionCredentials.typeName).toBe('oauth.v1.ConnectionCredentials');
    expect(ConnectionCredentials.method.putApiKey.input).toBe(ConnectionPutApiKeyRequestSchema);
    expect(ConnectionCredentials.method.deleteCredential.input).toBe(
      ConnectionDeleteCredentialRequestSchema,
    );
  });

  it('round-trips a ConnectionPutApiKeyRequest', () => {
    const msg = create(ConnectionPutApiKeyRequestSchema, {
      userId: 'u1',
      connectionId: 'c1',
      host: 'api.example.com',
      header: 'Authorization',
      scheme: 'Bearer',
      value: 'k',
    });
    const out = fromBinary(
      ConnectionPutApiKeyRequestSchema,
      toBinary(ConnectionPutApiKeyRequestSchema, msg),
    );
    expect(out.connectionId).toBe('c1');
    expect(out.host).toBe('api.example.com');
    expect(out.scheme).toBe('Bearer');
    expect(out.value).toBe('k');
  });
});

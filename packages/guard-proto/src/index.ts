export * from './gen/guard/v1/policy_guard_pb.js';
export * from './gen/guard/v1/key_distribution_pb.js';
export * from './gen/guard/v1/delegation_pb.js';
export * from './gen/guard/v1/principals_pb.js';
export * from './gen/guard/v1/tool_risk_pb.js';
export * from './gen/guard/v1/executor_pb.js';
export * from './gen/guard/v1/intent_judge_pb.js';
export * from './gen/platform/v1/registry_pb.js';
export * from './gen/platform/v1/model_pb.js';
export * from './gen/platform/v1/memory_pb.js';
export * from './gen/registry/v1/agent_admin_pb.js';
export * from './gen/registry/v1/tool_admin_pb.js';
export * from './gen/registry/v1/mcp_introspection_pb.js';
export * from './gen/registry/v1/tool_catalog_pb.js';
export * from './gen/registry/v1/channel_links_pb.js';
export * from './gen/computer/v1/computer_pb.js';
export * from './gen/runtime/v1/room_pb.js';
// platform.v1 (Agents) and registry.v1 (AgentAdmin) both define these messages; the
// star exports would be ambiguous, so the bare names resolve to registry.v1. platform.v1
// callers use only the Agents service descriptor, whose methods carry their own schemas.
export {
  type Agent,
  AgentSchema,
  type GetAgentRequest,
  GetAgentRequestSchema,
  type ListAgentsRequest,
  ListAgentsRequestSchema,
  type ListAgentsResponse,
  ListAgentsResponseSchema,
  type ResolveHandleRequest,
  ResolveHandleRequestSchema,
} from './gen/registry/v1/agent_admin_pb.js';

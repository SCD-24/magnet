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
export * from './gen/platform/v1/brain_pb.js';
export * from './gen/registry/v1/agent_admin_pb.js';
export * from './gen/registry/v1/tool_admin_pb.js';
export * from './gen/registry/v1/tool_catalog_pb.js';
export * from './gen/registry/v1/channel_links_pb.js';
export * from './gen/computer/v1/computer_pb.js';
export * from './gen/runtime/v1/room_pb.js';
export * from './gen/oauth/v1/broker_pb.js';
export * from './gen/spire/api/types/entry_pb.js';
export * from './gen/spire/api/types/federateswith_pb.js';
export * from './gen/spire/api/types/selector_pb.js';
export * from './gen/spire/api/types/spiffeid_pb.js';
export * from './gen/spire/api/types/status_pb.js';
export * from './gen/spire/api/types/x509svid_pb.js';
export * from './gen/spire/api/types/jwtsvid_pb.js';
export * from './gen/spire/api/agent/delegatedidentity/v1/delegatedidentity_pb.js';
// The SPIRE Entry service shares its name with the spire.api.types Entry message, so the
// service descriptor is exported as EntryService and the bare name stays the message type.
export {
  file_spire_api_server_entry_v1_entry,
  type CountEntriesRequest,
  CountEntriesRequestSchema,
  type CountEntriesRequest_Filter,
  CountEntriesRequest_FilterSchema,
  type CountEntriesResponse,
  CountEntriesResponseSchema,
  type ListEntriesRequest,
  ListEntriesRequestSchema,
  type ListEntriesRequest_Filter,
  ListEntriesRequest_FilterSchema,
  type ListEntriesResponse,
  ListEntriesResponseSchema,
  type GetEntryRequest,
  GetEntryRequestSchema,
  type BatchCreateEntryRequest,
  BatchCreateEntryRequestSchema,
  type BatchCreateEntryResponse,
  BatchCreateEntryResponseSchema,
  type BatchCreateEntryResponse_Result,
  BatchCreateEntryResponse_ResultSchema,
  type BatchUpdateEntryRequest,
  BatchUpdateEntryRequestSchema,
  type BatchUpdateEntryResponse,
  BatchUpdateEntryResponseSchema,
  type BatchUpdateEntryResponse_Result,
  BatchUpdateEntryResponse_ResultSchema,
  type BatchDeleteEntryRequest,
  BatchDeleteEntryRequestSchema,
  type BatchDeleteEntryResponse,
  BatchDeleteEntryResponseSchema,
  type BatchDeleteEntryResponse_Result,
  BatchDeleteEntryResponse_ResultSchema,
  type GetAuthorizedEntriesRequest,
  GetAuthorizedEntriesRequestSchema,
  type GetAuthorizedEntriesResponse,
  GetAuthorizedEntriesResponseSchema,
  type SyncAuthorizedEntriesRequest,
  SyncAuthorizedEntriesRequestSchema,
  type SyncAuthorizedEntriesResponse,
  SyncAuthorizedEntriesResponseSchema,
  type EntryRevision,
  EntryRevisionSchema,
  Entry as EntryService,
} from './gen/spire/api/server/entry/v1/entry_pb.js';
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

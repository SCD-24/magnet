import type { Client } from '@connectrpc/connect';
import { createBearerVerifier } from '@magnet/service-kit';
import type { Logger, VerifyLeaseOptions } from '@magnet/service-kit';
import type {
  AgentAdmin,
  Agents,
  ChannelLinks,
  Computer,
  KnowledgeAdmin,
  MemoryAdmin,
  ModelGateway,
  PolicyGuard,
  ProviderConnections,
  ToolAdmin,
  UserDirectory,
} from '@magnet/guard-proto';
import type pg from 'pg';
import type { BudgetLimits } from './agent-budget-default.js';
import type { AuthDeps } from './route-auth.js';
import type { SecretsDeps } from './secrets.js';
import type { SharedFilesService } from './shared-files.js';

/** Bearer verifier used by routes and the stream. */
export type Verifier = Pick<ReturnType<typeof createBearerVerifier>, 'verify'>;

/** Dependencies of {@link createRoutes}. */
export interface RoutesDeps extends SecretsDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  /** EnsureUser cache (see route-auth); absent means every request calls EnsureUser. */
  userCache?: AuthDeps['userCache'];
  agents: Client<typeof Agents>;
  pool: pg.Pool;
  webOrigin: string;
  /** Policy Guard client; absent in dev, approval decisions then answer 502. */
  guard?: Client<typeof PolicyGuard> | undefined;
  /** Registry ChannelLinks client; absent in dev, channel routes then answer 503. */
  channels?: Client<typeof ChannelLinks> | undefined;
  /** Registry AgentAdmin client; absent without REGISTRY_MTLS_URL, model route then answers 503. */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  /** ModelGateway client; absent when MODEL_GATEWAY_URL is unset, /v1/models then answers 503. */
  models?: Client<typeof ModelGateway> | undefined;
  /** ProviderConnections client; absent when MODEL_GATEWAY_URL is unset (routes answer 503). */
  providerConnections?: Client<typeof ProviderConnections> | undefined;
  /** WEB_SEARCH_PROVIDER; unset means GET /v1/model-providers reports web search as unavailable. */
  webSearchProvider?: string | undefined;
  /** Computer Runtime client; absent when COMPUTER_URL is unset, computer routes then answer 503. */
  computer?: Client<typeof Computer> | undefined;
  /** memory-engine MemoryAdmin client; absent when MEMORY_ENGINE_URL is unset, memory routes then answer 503. */
  memoryAdmin?: Client<typeof MemoryAdmin> | undefined;
  /** memory-engine KnowledgeAdmin client; absent when MEMORY_ENGINE_URL is unset, the retrieval routes then answer 503. */
  knowledgeAdmin?: Client<typeof KnowledgeAdmin> | undefined;
  /** Tool registry ToolAdmin client; absent when TOOL_REGISTRY_URL is unset, the agent tools routes then answer 503. */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  /** HMAC key of computer view tickets; absent when COMPUTER_TICKET_SECRET is unset (routes answer 503). */
  computerTicketSecret?: string | undefined;
  /** False when no real VM driver is deployed: the computer status says so and tickets answer 503. */
  computerVmsAvailable?: boolean | undefined;
  /**
   * NATIVE_DEVELOPMENT: the native development features - the Developer and QA setups, the dev
   * skills, and new grants of the plan tool; off by default.
   */
  nativeDevelopment?: boolean | undefined;
  /** Clock in epoch milliseconds for ticket expiry (tests). */
  now?: (() => number) | undefined;
  /** Shared folder storage; absent without SHARED_FILES_S3_*, /v1/shared-files then answers 503. */
  sharedFiles?: SharedFilesService | undefined;
  /** Deadline for the /v1/me ListConnections call; defaults to `ME_PROVIDERS_TIMEOUT_MS`. */
  providersTimeoutMs?: number | undefined;
  /** Deployment default budget limits (AGENT_DEFAULT_*_BUDGET_USD_MICROS); absent = built-in. */
  deploymentBudget?: BudgetLimits | undefined;
  /** Server build (MAGNET_VERSION / MAGNET_BUILT_AT); absent means /v1/me has no `server` field. */
  server?: { version: string; builtAt?: string } | undefined;
  /** MAGNET_LICENSE_KEY; unset means no key. Sent only to the license server, never logged. */
  licenseKey?: string | undefined;
  /** MAGNET_LICENSE_SERVER_URL; unset means no lease requests (state `unregistered`, cap 1). */
  licenseServerUrl?: string | undefined;
  /** PUT /v1/admin/license: make a lease request now (the lease loop); absent without the loop. */
  renewLease?: (() => Promise<unknown>) | undefined;
  /**
   * Test seam of PUT /v1/admin/license and GET /v1/me: replaces the compiled-in lease public keys.
   * Never set outside tests.
   */
  licensePublicKeys?: VerifyLeaseOptions['publicKeys'];
  /** Receives warnings the routes cannot answer with. */
  logger?: Logger | undefined;
}

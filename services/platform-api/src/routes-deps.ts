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

export type Verifier = Pick<ReturnType<typeof createBearerVerifier>, 'verify'>;

export interface RoutesDeps extends SecretsDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  userCache?: AuthDeps['userCache'];
  agents: Client<typeof Agents>;
  pool: pg.Pool;
  webOrigin: string;
  guard?: Client<typeof PolicyGuard> | undefined;
  channels?: Client<typeof ChannelLinks> | undefined;
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  models?: Client<typeof ModelGateway> | undefined;
  providerConnections?: Client<typeof ProviderConnections> | undefined;
  webSearchProvider?: string | undefined;
  computer?: Client<typeof Computer> | undefined;
  memoryAdmin?: Client<typeof MemoryAdmin> | undefined;
  knowledgeAdmin?: Client<typeof KnowledgeAdmin> | undefined;
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  computerTicketSecret?: string | undefined;
  computerVmsAvailable?: boolean | undefined;
  nativeDevelopment?: boolean | undefined;
  now?: (() => number) | undefined;
  sharedFiles?: SharedFilesService | undefined;
  providersTimeoutMs?: number | undefined;
  deploymentBudget?: BudgetLimits | undefined;
  server?: { version: string; builtAt?: string } | undefined;
  licenseKey?: string | undefined;
  licenseServerUrl?: string | undefined;
  renewLease?: (() => Promise<unknown>) | undefined;
  licensePublicKeys?: VerifyLeaseOptions['publicKeys'];
  logger?: Logger | undefined;
}

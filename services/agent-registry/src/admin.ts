import type { ConnectRouter, HandlerContext, ServiceImpl } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { AgentAdmin } from '@magnet/guard-proto';
import { requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import {
  approveAgentRequestTx,
  createAgentRequestTx,
  listAgentRequestsTx,
  rejectAgentRequestTx,
} from './agent-requests.js';
import { setAgentSetupTx } from './agent-setup.js';
import { setAgentToolsTx } from './agent-tools.js';
import { setDelegationTargetsTx } from './delegation-targets.js';
import {
  archiveAgentTx,
  createAgentTx,
  getAgentTx,
  listAgentsTx,
  renameHandleTx,
  toAgent,
} from './agents.js';
import { parseInput, userIdSchema } from './common.js';
import {
  createDefinitionVersionTx,
  deployDefinitionTx,
  getDefinitionTx,
  rollbackDeploymentTx,
  setAgentEffortTx,
  setAgentModelTx,
  updateAgentProfileTx,
} from './definitions.js';
import { resolveHandle } from './handles.js';
import { purgeAgentTx } from './purge.js';
import { getToolPermissionsTx, setToolPermissionsTx } from './tool-permissions.js';
import { listTriggerSources } from './trigger-sources.js';
import { setDefaultAgentTx } from './default-agent.js';
import { unarchiveAgentTx } from './unarchive.js';

const ids = (...services: string[]): readonly string[] => services.map(spiffeId);
const PLATFORM = ids('platform-api');

/** Allowed caller SPIFFE IDs per AgentAdmin RPC (documented in the README). */
export const ALLOWED_CALLERS = {
  createAgent: PLATFORM,
  getAgent: PLATFORM,
  listAgents: PLATFORM,
  renameHandle: PLATFORM,
  archiveAgent: PLATFORM,
  unarchiveAgent: PLATFORM,
  setDefaultAgent: PLATFORM,
  purgeAgent: PLATFORM,
  resolveHandle: ids('channel-gateway', 'platform-api'),
  createDefinitionVersion: PLATFORM,
  getDefinition: ids('platform-api', 'agent-runtime', 'task-scheduler'),
  deployDefinition: PLATFORM,
  rollbackDeployment: PLATFORM,
  setAgentModel: PLATFORM,
  setAgentEffort: PLATFORM,
  setAgentTools: PLATFORM,
  setAgentSetup: PLATFORM,
  getToolPermissions: PLATFORM,
  setToolPermissions: PLATFORM,
  updateAgentProfile: PLATFORM,
  setDelegationTargets: PLATFORM,
  createAgentRequest: ids('policy-guard'),
  listAgentRequests: PLATFORM,
  approveAgentRequest: PLATFORM,
  rejectAgentRequest: PLATFORM,
  listTriggerSources: ids('task-scheduler'),
} as const;

const userOnly = z.object({ userId: userIdSchema });

/** Wrap a transactional handler with the caller check and the acting user's RLS context. */
function scopedFor(pool: pg.Pool) {
  return <R extends { userId: string }, T>(
      allowed: readonly string[],
      run: (client: pg.PoolClient, req: R) => Promise<T>,
    ) =>
    (req: R, ctx: HandlerContext): Promise<T> => {
      requireCaller(ctx, allowed);
      const { userId } = parseInput(userOnly, req);
      return withUserContext(pool, userId, (c) => run(c, req));
    };
}

/** ListTriggerSources handler: task-scheduler only, cross-tenant (no acting user). */
function triggerSourcesHandler(pool: pg.Pool) {
  return (req: { pageSize: number; pageToken: string }, ctx: HandlerContext) => {
    requireCaller(ctx, ALLOWED_CALLERS.listTriggerSources);
    return listTriggerSources(pool, req);
  };
}

/** ResolveHandle handler: unscoped (no acting user), restricted to its allowed callers. */
function resolveHandleHandler(pool: pg.Pool) {
  return (req: { handle: string }, ctx: HandlerContext) => {
    requireCaller(ctx, ALLOWED_CALLERS.resolveHandle);
    return resolveHandle(pool, req.handle);
  };
}

/** Handlers without an acting user: ResolveHandle and ListTriggerSources. */
function unscopedHandlers(pool: pg.Pool) {
  return {
    resolveHandle: resolveHandleHandler(pool),
    listTriggerSources: triggerSourcesHandler(pool),
  };
}

/** Archive, unarchive, set-default and permanent-delete handlers. */
function retirementHandlers(scoped: ReturnType<typeof scopedFor>) {
  const a = ALLOWED_CALLERS;
  return {
    archiveAgent: scoped(a.archiveAgent, archiveAgentTx),
    unarchiveAgent: scoped(a.unarchiveAgent, unarchiveAgentTx),
    setDefaultAgent: scoped(a.setDefaultAgent, setDefaultAgentTx),
    purgeAgent: scoped(a.purgeAgent, purgeAgentTx),
  };
}

/** UpdateAgentProfile and SetDelegationTargets handlers. */
function profileHandlers(scoped: ReturnType<typeof scopedFor>) {
  const a = ALLOWED_CALLERS;
  return {
    updateAgentProfile: scoped(a.updateAgentProfile, updateAgentProfileTx),
    setDelegationTargets: scoped(a.setDelegationTargets, setDelegationTargetsTx),
  };
}

/** Get/SetToolPermissions handlers. */
function toolPermissionHandlers(scoped: ReturnType<typeof scopedFor>) {
  const a = ALLOWED_CALLERS;
  return {
    getToolPermissions: scoped(a.getToolPermissions, getToolPermissionsTx),
    setToolPermissions: scoped(a.setToolPermissions, setToolPermissionsTx),
  };
}

/** SetAgentModel and SetAgentEffort handlers. */
function modelHandlers(scoped: ReturnType<typeof scopedFor>) {
  const a = ALLOWED_CALLERS;
  return {
    setAgentModel: scoped(a.setAgentModel, setAgentModelTx),
    setAgentEffort: scoped(a.setAgentEffort, setAgentEffortTx),
  };
}

/**
 * Build the AgentAdmin handlers backed by Postgres (RLS-scoped per acting user).
 * @param pool - pg pool.
 * @returns the AgentAdmin service implementation.
 */
export function createAdminHandlers(pool: pg.Pool): ServiceImpl<typeof AgentAdmin> {
  const scoped = scopedFor(pool);
  const a = ALLOWED_CALLERS;
  return {
    createAgent: scoped(a.createAgent, async (c, r) => toAgent(await createAgentTx(c, r))),
    getAgent: scoped(a.getAgent, getAgentTx),
    listAgents: scoped(a.listAgents, listAgentsTx),
    renameHandle: scoped(a.renameHandle, renameHandleTx),
    ...retirementHandlers(scoped),
    createDefinitionVersion: scoped(a.createDefinitionVersion, createDefinitionVersionTx),
    getDefinition: scoped(a.getDefinition, getDefinitionTx),
    deployDefinition: scoped(a.deployDefinition, deployDefinitionTx),
    rollbackDeployment: scoped(a.rollbackDeployment, rollbackDeploymentTx),
    ...modelHandlers(scoped),
    setAgentTools: scoped(a.setAgentTools, setAgentToolsTx),
    setAgentSetup: scoped(a.setAgentSetup, setAgentSetupTx),
    ...toolPermissionHandlers(scoped),
    ...profileHandlers(scoped),
    createAgentRequest: scoped(a.createAgentRequest, createAgentRequestTx),
    listAgentRequests: scoped(a.listAgentRequests, listAgentRequestsTx),
    approveAgentRequest: scoped(a.approveAgentRequest, approveAgentRequestTx),
    rejectAgentRequest: scoped(a.rejectAgentRequest, rejectAgentRequestTx),
    ...unscopedHandlers(pool),
  };
}

/**
 * Register the AgentAdmin service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 */
export function registerAdmin(router: ConnectRouter, pool: pg.Pool): void {
  router.service(AgentAdmin, createAdminHandlers(pool));
}

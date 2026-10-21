import type { ConnectRouter, HandlerContext, ServiceImpl } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { ChannelLinks } from '@magnet/guard-proto';
import { requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import {
  confirmCode,
  createCode,
  defaultIdentity,
  destinationAllowed,
  listIdentities,
  previewCode,
  resolveSender,
  setDefaultIdentity,
  unlinkIdentity,
} from './channel-links-store.js';
import { getPrefs, setPrefs } from './channel-prefs.js';
import { pageSchema, parseInput, ulidSchema, userIdSchema } from './common.js';

const ids = (...services: string[]): readonly string[] => services.map(spiffeId);
const GATEWAY = ids('channel-gateway');
const PLATFORM = ids('platform-api');

/** Allowed caller SPIFFE IDs per ChannelLinks RPC (documented in the README). */
export const CHANNEL_LINKS_ALLOWED_CALLERS = {
  resolveChannelSender: GATEWAY,
  createLinkCode: GATEWAY,
  checkDestination: GATEWAY,
  previewLinkCode: PLATFORM,
  confirmLinkCode: PLATFORM,
  listChannelIdentities: PLATFORM,
  unlinkChannelIdentity: PLATFORM,
  setDefaultNotificationIdentity: PLATFORM,
  setAgentNotificationPrefs: PLATFORM,
  getAgentNotificationPrefs: ids('platform-api', 'agent-runtime'),
  getNotificationRoute: ids('agent-runtime'),
} as const;

const MAX_FIELD = 256;
const MAX_TEXT = 2048;
const kind = z.enum(['slack', 'teams', 'email', 'sms']);
const text = z.string().min(1).max(MAX_FIELD);
const code = z.string().min(1).max(MAX_FIELD);
const resolveS = z.object({ kind, externalUserId: text, conversationKey: text });
const createS = z.object({
  kind,
  externalUserId: text,
  display: z.string().max(MAX_TEXT),
  address: z.string().max(MAX_TEXT),
});
const codeS = z.object({ code });
const confirmS = z.object({ userId: userIdSchema, code });
const listS = pageSchema.extend({ userId: userIdSchema });
const identS = z.object({ userId: userIdSchema, identityId: ulidSchema });
const destS = z.object({ userId: userIdSchema, kind, externalUserId: text });
const MAX_INT32 = 2147483647;
const agentS = z.object({ userId: userIdSchema, agentId: ulidSchema });
const setPrefsS = agentS.extend({
  expectedVersion: z.number().int().min(0).max(MAX_INT32).optional(),
});

function guard<R, T>(
  allowed: readonly string[],
  schema: z.ZodTypeAny,
  run: (req: R) => Promise<T>,
) {
  return (req: R, ctx: HandlerContext): Promise<T> => {
    requireCaller(ctx, allowed);
    parseInput(schema, req);
    return run(req);
  };
}

async function route(c: pg.PoolClient, userId: string, agentId: string) {
  const prefs = await getPrefs(c, userId, agentId);
  const destination = await defaultIdentity(c, userId);
  return {
    quietStartMin: prefs.quietStartMin,
    quietEndMin: prefs.quietEndMin,
    timezone: prefs.timezone,
    batchWindowSecs: prefs.batchWindowSecs,
    ...(destination === undefined ? {} : { destination }),
  };
}

type Impl = ServiceImpl<typeof ChannelLinks>;
const a = CHANNEL_LINKS_ALLOWED_CALLERS;

const asUser =
  (pool: pg.Pool) =>
  <R extends { userId: string }, T>(fn: (c: pg.PoolClient, r: R) => Promise<T>) =>
  (r: R) =>
    withUserContext(pool, r.userId, (c) => fn(c, r));

function codeHandlers(
  pool: pg.Pool,
): Pick<Impl, 'resolveChannelSender' | 'createLinkCode' | 'previewLinkCode' | 'confirmLinkCode'> {
  return {
    resolveChannelSender: guard(a.resolveChannelSender, resolveS, (r) => resolveSender(pool, r)),
    createLinkCode: guard(a.createLinkCode, createS, (r) => createCode(pool, r)),
    previewLinkCode: guard(a.previewLinkCode, codeS, (r) => previewCode(pool, r.code)),
    confirmLinkCode: guard(a.confirmLinkCode, confirmS, async (r) => ({
      identity: await confirmCode(pool, r.userId, r.code),
    })),
  };
}

type IdentityImpl = Pick<Impl, 'listChannelIdentities' | 'checkDestination'>;

/**
 * Handlers that mutate channel identities.
 * @param pool - pg pool.
 * @returns the unlink and set-default handlers.
 */
function identityMutationHandlers(
  pool: pg.Pool,
): Pick<Impl, 'unlinkChannelIdentity' | 'setDefaultNotificationIdentity'> {
  const as = asUser(pool);
  return {
    unlinkChannelIdentity: guard(
      a.unlinkChannelIdentity,
      identS,
      as(async (c, r) => {
        await unlinkIdentity(c, r.userId, r.identityId);
        return {};
      }),
    ),
    setDefaultNotificationIdentity: guard(
      a.setDefaultNotificationIdentity,
      identS,
      as(async (c, r) => {
        await setDefaultIdentity(c, r.userId, r.identityId);
        return {};
      }),
    ),
  };
}

function identityHandlers(pool: pg.Pool): IdentityImpl {
  const as = asUser(pool);
  return {
    listChannelIdentities: guard(
      a.listChannelIdentities,
      listS,
      as((c, r) => listIdentities(c, r.userId, r.pageSize, r.pageToken)),
    ),
    checkDestination: guard(
      a.checkDestination,
      destS,
      as(async (c, r) => ({
        allowed: await destinationAllowed(c, r.userId, r.kind, r.externalUserId),
      })),
    ),
  };
}

/**
 * Handlers for per-agent notification prefs.
 * @param pool - pg pool.
 * @returns the get/set prefs handlers.
 */
function agentPrefsHandlers(
  pool: pg.Pool,
): Pick<Impl, 'getAgentNotificationPrefs' | 'setAgentNotificationPrefs'> {
  const as = asUser(pool);
  return {
    getAgentNotificationPrefs: guard(
      a.getAgentNotificationPrefs,
      agentS,
      as(async (c, r) => ({
        prefs: await getPrefs(c, r.userId, r.agentId),
      })),
    ),
    setAgentNotificationPrefs: guard(
      a.setAgentNotificationPrefs,
      setPrefsS,
      as(async (c, r) => ({
        prefs: await setPrefs(c, r.userId, r.agentId, r.prefs, r.expectedVersion),
      })),
    ),
  };
}

function prefsHandlers(pool: pg.Pool): Pick<Impl, 'getNotificationRoute'> {
  const as = asUser(pool);
  return {
    getNotificationRoute: guard(
      a.getNotificationRoute,
      agentS,
      as((c, r) => route(c, r.userId, r.agentId)),
    ),
  };
}

/**
 * Build the ChannelLinks handlers.
 * @param pool - pg pool.
 * @returns the ChannelLinks service implementation.
 */
export function createChannelLinksHandlers(pool: pg.Pool): Impl {
  return {
    ...codeHandlers(pool),
    ...identityHandlers(pool),
    ...identityMutationHandlers(pool),
    ...prefsHandlers(pool),
    ...agentPrefsHandlers(pool),
  };
}

/**
 * Register the ChannelLinks service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 */
export function registerChannelLinks(router: ConnectRouter, pool: pg.Pool): void {
  router.service(ChannelLinks, createChannelLinksHandlers(pool));
}

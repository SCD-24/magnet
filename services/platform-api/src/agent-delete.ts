import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  AgentNotArchivedError,
  releaseAgentFolder,
  requireArchived,
  withUserContext,
} from '@magnet/db';
import { DeleteOwnComputerReason } from '@magnet/guard-proto';
import type { Computer, KnowledgeAdmin, MemoryAdmin } from '@magnet/guard-proto';
import { sendError } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { failRegistry } from './agent-model.js';
import type { AgentModelDeps } from './agent-model.js';
import { promoteLead, recordLeadChanges } from './room-lead.js';
import { sendUpstreamError } from './upstream-errors.js';

const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ARCHIVED = 'archived';
const MEMORY_PAGE_SIZE = 100;

export const AGENT_PERMANENT_PATH = /^\/v1\/agents\/([^/]+)\/permanent$/;

export interface AgentDeleteDeps extends AgentModelDeps {
  pool: pg.Pool;
  memoryAdmin?: Client<typeof MemoryAdmin> | undefined;
  knowledgeAdmin?: Client<typeof KnowledgeAdmin> | undefined;
  computer?: Pick<Client<typeof Computer>, 'deleteOwnComputer'> | undefined;
}

const REMOVE_MEMBERS_SQL = 'DELETE FROM runtime.room_member WHERE user_id = $1 AND agent_id = $2';
const FILES_ROLE_SQL = 'SET LOCAL ROLE platform_api_files';
const REMOVE_ROUTINES_SQL = 'DELETE FROM scheduling.routine WHERE user_id = $1 AND agent_id = $2';

async function clearMemories(
  admin: Client<typeof MemoryAdmin>,
  userId: string,
  agentId: string,
): Promise<void> {
  for (;;) {
    const page = await admin.listMemories({
      userId,
      agentId,
      pageSize: MEMORY_PAGE_SIZE,
      pageToken: '',
    });
    if (page.items.length === 0) return;
    for (const item of page.items) {
      await admin.deleteMemory({ userId, agentId, memoryId: item.id });
    }
  }
}

async function clearPins(
  admin: Client<typeof KnowledgeAdmin>,
  userId: string,
  agentId: string,
): Promise<void> {
  try {
    await admin.deleteAgentPins({ userId, agentId });
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.Unimplemented) return;
    throw err;
  }
}

async function clearKnowledge(
  deps: AgentDeleteDeps,
  userId: string,
  agentId: string,
): Promise<void> {
  if (deps.memoryAdmin !== undefined) await clearMemories(deps.memoryAdmin, userId, agentId);
  if (deps.knowledgeAdmin !== undefined) await clearPins(deps.knowledgeAdmin, userId, agentId);
}

async function deleteComputer(
  deps: AgentDeleteDeps,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<boolean> {
  if (deps.computer === undefined) return true;
  try {
    await deps.computer.deleteOwnComputer({
      ...ids,
      reason: DeleteOwnComputerReason.AGENT_DELETED,
    });
    return true;
  } catch {
    sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'computer runtime unavailable');
    return false;
  }
}

async function releaseOwnFolder(c: pg.PoolClient, userId: string, agentId: string): Promise<void> {
  await c.query(FILES_ROLE_SQL);
  await releaseAgentFolder(c, userId, agentId);
  await c.query('RESET ROLE');
}

function clearOwnedRows(pool: pg.Pool, userId: string, agentId: string): Promise<void> {
  return withUserContext(pool, userId, async (c) => {
    await releaseOwnFolder(c, userId, agentId);
    await c.query(REMOVE_ROUTINES_SQL, [userId, agentId]);
    const changes = await promoteLead(c, userId, agentId, null);
    await c.query(REMOVE_MEMBERS_SQL, [userId, agentId]);
    await recordLeadChanges(c, userId, agentId, changes, 'agent_deleted');
  });
}

async function stillArchived(
  deps: AgentDeleteDeps,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<boolean> {
  try {
    await withUserContext(deps.pool, ids.userId, async (c) => {
      await c.query(FILES_ROLE_SQL);
      await requireArchived(c, ids.agentId);
    });
    return true;
  } catch (err) {
    if (err instanceof AgentNotArchivedError) {
      sendError(res, HTTP_CONFLICT, 'not_archived', 'archive the agent before deleting it');
    } else {
      sendUpstreamError(res, err, 'agent_cleanup_failed');
    }
    return false;
  }
}

async function isArchived(
  deps: AgentDeleteDeps,
  admin: NonNullable<AgentModelDeps['agentAdmin']>,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<boolean> {
  try {
    const agent = await admin.getAgent({ ...ids, includeArchived: true });
    if (agent.status === ARCHIVED) return true;
    sendError(res, HTTP_CONFLICT, 'not_archived', 'archive the agent before deleting it');
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) {
      sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
    } else {
      await failRegistry({ deps, ...ids, res }, err);
    }
  }
  return false;
}

async function purge(
  deps: AgentDeleteDeps,
  admin: NonNullable<AgentModelDeps['agentAdmin']>,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<boolean> {
  try {
    await admin.purgeAgent({ ...ids, eventId: ulid() });
    return true;
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.FailedPrecondition) {
      sendError(res, HTTP_CONFLICT, 'not_archived', 'archive the agent before deleting it');
    } else {
      await failRegistry({ deps, ...ids, res }, err);
    }
    return false;
  }
}

async function cleanup(
  deps: AgentDeleteDeps,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<boolean> {
  try {
    await clearKnowledge(deps, ids.userId, ids.agentId);
    await clearOwnedRows(deps.pool, ids.userId, ids.agentId);
    return true;
  } catch (err) {
    if (err instanceof AgentNotArchivedError) {
      sendError(res, HTTP_CONFLICT, 'not_archived', 'archive the agent before deleting it');
    } else {
      sendUpstreamError(res, err, 'agent_cleanup_failed');
    }
    return false;
  }
}

export async function deleteAgentPermanently(
  deps: AgentDeleteDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<void> {
  const admin = deps.agentAdmin;
  if (admin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'agent_admin_unavailable', 'agent admin unavailable');
  }
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const ids = { userId, agentId };
  if (!(await isArchived(deps, admin, ids, res))) return;
  if (!(await stillArchived(deps, ids, res))) return;
  if (!(await deleteComputer(deps, ids, res))) return;
  if (!(await cleanup(deps, ids, res))) return;
  if (!(await purge(deps, admin, ids, res))) return;
  res.writeHead(HTTP_NO_CONTENT).end();
}

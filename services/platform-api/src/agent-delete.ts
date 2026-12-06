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
/** Memories fetched per page while clearing an agent's memory. */
const MEMORY_PAGE_SIZE = 100;

/** Path of the permanent-delete endpoint (DELETE); capture 1 is the agent id. */
export const AGENT_PERMANENT_PATH = /^\/v1\/agents\/([^/]+)\/permanent$/;

/** Dependencies of the permanent agent delete. */
export interface AgentDeleteDeps extends AgentModelDeps {
  pool: pg.Pool;
  /** memory-engine client; when absent the agent's memories are not cleared (dev only). */
  memoryAdmin?: Client<typeof MemoryAdmin> | undefined;
  /** memory-engine KnowledgeAdmin client; when absent the agent's pins are not removed (dev only). */
  knowledgeAdmin?: Client<typeof KnowledgeAdmin> | undefined;
  /** Computer Runtime client; when absent no VM is deleted (dev only). */
  computer?: Pick<Client<typeof Computer>, 'deleteOwnComputer'> | undefined;
}

// A room whose lead is the agent passes its lead to the earliest-joined other member first (the
// room policy needs the lead to be a member), then the agent leaves every room; its routines go
// with it.
const REMOVE_MEMBERS_SQL = 'DELETE FROM runtime.room_member WHERE user_id = $1 AND agent_id = $2';
const FILES_ROLE_SQL = 'SET LOCAL ROLE platform_api_files';
const REMOVE_ROUTINES_SQL = 'DELETE FROM scheduling.routine WHERE user_id = $1 AND agent_id = $2';

/** Delete every memory of the agent, one page at a time. */
async function clearMemories(
  admin: Client<typeof MemoryAdmin>,
  userId: string,
  agentId: string,
): Promise<void> {
  for (;;) {
    // Deleting shifts the list, so always read the first page until it comes back empty.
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

/**
 * Remove every pin of the agent, whatever the pins flag says. A memory-engine without the
 * KnowledgeAdmin service answers Unimplemented and can hold no pin, so that is "no pins".
 */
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

/** Clear the agent's memories, then its pins; a missing client is skipped. */
async function clearKnowledge(
  deps: AgentDeleteDeps,
  userId: string,
  agentId: string,
): Promise<void> {
  if (deps.memoryAdmin !== undefined) await clearMemories(deps.memoryAdmin, userId, agentId);
  if (deps.knowledgeAdmin !== undefined) await clearPins(deps.knowledgeAdmin, userId, agentId);
}

/**
 * Delete the agent's own VM (and its computer settings) before anything irreversible; answers 503
 * `computer_unavailable` and returns false on any failure. Skipped only when no Computer Runtime client is configured
 * (COMPUTER_URL unset), where no VM can exist; independent of `computerVmsAvailable`.
 */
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

/**
 * Release the agent's own shared folder (`agents/<agent>/`) through the normal retention path
 * (#1430 D1): its rows are deleted and each object key gets a release row, so the sweep removes
 * the objects after the 7-day window. Runs first in the cleanup transaction, as the role the web
 * path writes shared files as, then returns to the login role, so the room steps and the deferred
 * room triggers at commit run as before. A login that may not assume the role fails here and the
 * whole transaction rolls back (the delete is safe to retry). The object store is not called.
 *
 * `RESET ROLE` returns the session to its login role, which is right only while the platform-api
 * pool sets no session role of its own (it sets none today). If a future change adds `SET ROLE x`
 * on connect to this pool, save and restore the role here instead: `RESET ROLE` would drop it for
 * the rest of the transaction and, as it is not LOCAL, after the commit.
 */
async function releaseOwnFolder(c: pg.PoolClient, userId: string, agentId: string): Promise<void> {
  await c.query(FILES_ROLE_SQL);
  await releaseAgentFolder(c, userId, agentId);
  await c.query('RESET ROLE');
}

/**
 * Drop the agent's routines and its room memberships in one transaction, promoting a new lead in
 * each room it led and recording one `room.lead_changed` per room that still has a member.
 */
function clearOwnedRows(pool: pg.Pool, userId: string, agentId: string): Promise<void> {
  return withUserContext(pool, userId, async (c) => {
    await releaseOwnFolder(c, userId, agentId);
    await c.query(REMOVE_ROUTINES_SQL, [userId, agentId]);
    const changes = await promoteLead(c, userId, agentId, null);
    await c.query(REMOVE_MEMBERS_SQL, [userId, agentId]);
    await recordLeadChanges(c, userId, agentId, changes, 'agent_deleted');
  });
}

/**
 * Re-check, before anything irreversible (the VM, memories and pins), that the agent was not
 * unarchived since the registry check; answers 409 `not_archived` (or 5xx) and returns false
 * when it was. The release re-checks under the user lock inside its own transaction, which stays
 * the authoritative check (#1430 L3, N3).
 */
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

/** Whether the agent is archived; otherwise answers 404 / 409 / 502 / 503 and returns false. */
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

/** Ask the registry to delete the agent; otherwise answers 404 / 409 / 502 / 503 and returns false. */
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

/**
 * Clear the agent's knowledge, then its own rows; otherwise answers 409 or 5xx and returns false.
 * An agent unarchived after the first check makes the release refuse (the transaction rolls back,
 * nothing is lost): that is the 409 `not_archived` of the first check (#1430 N3).
 */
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

/**
 * Handle `DELETE /v1/agents/:id/permanent`: permanently delete one of the caller's ARCHIVED
 * agents. Its own VM is deleted first, then its memories, routines and room memberships are removed (a room it led gets a new lead), then the registry
 * deletes the agent (definitions, handle claim, deployments) and appends an `agent.deleted`
 * event, on which agent-runtime cancels the agent's running tasks. Messages and events it
 * authored stay, attributed to a deleted agent. Answers 204, 400 `invalid_id`, 404 `not_found`
 * (unknown, another user's, or already deleted), 409 `not_archived`, and 503
 * `agent_admin_unavailable`/`registry_unavailable`/`computer_unavailable`. A failure part-way is safe to retry.
 * @param deps - registry clients, memory client and pool.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param res - response.
 */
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

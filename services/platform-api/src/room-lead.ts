/*
 * The room lead rule: a room with 2 or more agents has a lead. Applied at creation, on PATCH and
 * when a member joins; when the lead leaves, the earliest-joined remaining member takes over.
 * Rooms made before the rule may still have none (legacy); routing keeps its no-lead fallback for
 * them, so there is no database invariant.
 */
import type { RoomLeadChangedPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { HTTP_CONFLICT, fail } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

/** A room with at least this many agent members must have a lead. */
export const LEAD_MIN_MEMBERS = 2;

/** The caller of a room route: the tenant, and its default agent ('' when none). */
export interface RoomCaller {
  userId: string;
  defaultAgentId: string;
}

const MEMBER_COUNT_SQL = 'SELECT count(*)::int AS n FROM runtime.room_member WHERE room_id = $1';
const FILL_LEAD_SQL = `UPDATE runtime.room SET version = version + 1, lead_agent_id = COALESCE(
    (SELECT agent_id FROM runtime.room_member WHERE room_id = $1 AND agent_id::text = $3::text),
    (SELECT agent_id FROM runtime.room_member WHERE room_id = $1
      ORDER BY joined_at, agent_id LIMIT 1))
  WHERE id = $1 AND user_id = $2 AND lead_agent_id IS NULL
    AND (SELECT count(*) FROM runtime.room_member WHERE room_id = $1) >= $4`;

// The leaving lead's rooms (one room when $3 is set) pass the lead to the earliest-joined other
// member, or to nobody. Run before the member row goes: the deferred room_member_keeps_lead
// trigger then sees a lead that is still a member.
const PROMOTE_SQL = `UPDATE runtime.room r SET version = version + 1, lead_agent_id = (
    SELECT m.agent_id FROM runtime.room_member m WHERE m.room_id = r.id AND m.agent_id <> $2
    ORDER BY m.joined_at, m.agent_id LIMIT 1)
  WHERE r.user_id = $1 AND r.lead_agent_id = $2 AND ($3::text IS NULL OR r.id::text = $3::text)
  RETURNING r.id AS "roomId", r.lead_agent_id AS "leadAgentId"`;
const LEAD_CHANGED_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, 'room.lead_changed', $2, now(), $3, 'platform-api', 'user')`;

/** One room whose lead left: the new lead, or null when no member remains. */
export interface LeadChange {
  roomId: string;
  leadAgentId: string | null;
}

/**
 * Hand the lead of the rooms `agentId` leads to each room's earliest-joined other member (null
 * when none remains) and bump their versions. Call before deleting the agent's member rows.
 * @param c - client in the caller's tenant context; the rooms are locked by the update.
 * @param userId - the tenant.
 * @param agentId - the leaving lead.
 * @param roomId - only this room; null for every room the agent leads.
 * @returns the rooms whose lead changed.
 */
export async function promoteLead(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  roomId: string | null,
): Promise<LeadChange[]> {
  return (await c.query<LeadChange>(PROMOTE_SQL, [userId, agentId, roomId])).rows;
}

/**
 * Append one `room.lead_changed` event per room that has a new lead (none for a room left
 * empty), as the event-insert role, which nothing inherits and which has no SELECT (so no
 * RETURNING). `SET LOCAL` lasts to the end of the transaction, so this must be its last statement;
 * the deferred constraint triggers are checked first, as the caller's role.
 * @param c - client in the caller's tenant context.
 * @param userId - the tenant.
 * @param previousLeadAgentId - the lead that left.
 * @param changes - the result of {@link promoteLead}.
 * @param reason - why the lead left.
 */
export async function recordLeadChanges(
  c: pg.PoolClient,
  userId: string,
  previousLeadAgentId: string,
  changes: LeadChange[],
  reason: RoomLeadChangedPayload['reason'],
): Promise<void> {
  const led = changes.filter((ch) => ch.leadAgentId !== null);
  if (led.length === 0) return;
  // The deferred room lead triggers read runtime.room, which the event role cannot: run them now.
  await c.query('SET CONSTRAINTS ALL IMMEDIATE');
  await c.query('SET LOCAL ROLE platform_api_room_events');
  for (const { roomId, leadAgentId } of led) {
    const payload: RoomLeadChangedPayload = { roomId, leadAgentId, previousLeadAgentId, reason };
    await c.query(LEAD_CHANGED_SQL, [ulid(), JSON.stringify(payload), userId]);
  }
}

/**
 * The lead a new room starts with: the requested one; else, with 2 or more agents, the caller's
 * default agent when it is one of them, else the first agent. A 1-agent room gets no lead unless
 * one was requested.
 * @param agentIds - the room's agents, in request order.
 * @param requested - the lead the request named, if any.
 * @param defaultAgentId - the caller's default agent ('' when none).
 */
export function initialLead(
  agentIds: string[],
  requested: string | null | undefined,
  defaultAgentId: string,
): string | null {
  if (requested != null) return requested;
  if (agentIds.length < LEAD_MIN_MEMBERS) return null;
  return agentIds.includes(defaultAgentId) ? defaultAgentId : (agentIds[0] ?? null);
}

/**
 * Refuse clearing the lead of a room with 2 or more agents.
 * @param c - client in the caller's tenant context, with the room locked.
 * @param roomId - the room.
 * @returns 409 `lead_required`, or null when the room may go without a lead.
 */
export async function refuseLeadClear(c: pg.PoolClient, roomId: string): Promise<Outcome | null> {
  const count = await c.query<{ n: number }>(MEMBER_COUNT_SQL, [roomId]);
  if ((count.rows[0]?.n ?? 0) < LEAD_MIN_MEMBERS) return null;
  return fail(HTTP_CONFLICT, 'lead_required', 'a room with 2 or more agents must have a lead');
}

/**
 * After a member joins: give a leadless room that now has 2 or more agents a lead (the caller's
 * default agent when it is a member, else the earliest-joined member) and bump its version. A
 * room that already has a lead, or still has 1 agent, is left as it is.
 * @param c - client in the caller's tenant context, with the room locked.
 * @param roomId - the room.
 * @param caller - the tenant and its default agent.
 */
export async function fillLead(
  c: pg.PoolClient,
  roomId: string,
  caller: RoomCaller,
): Promise<void> {
  await c.query(FILL_LEAD_SQL, [roomId, caller.userId, caller.defaultAgentId, LEAD_MIN_MEMBERS]);
}

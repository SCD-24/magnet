/** The lead rules of the Platform's rooms, as the rooms mock applies them. */

/** A room with at least this many agent members must have a lead (the Platform's rule). */
const LEAD_MIN_MEMBERS = 2;

interface LeadMember {
  agent_id: string;
  joined_at: string;
}

interface LeadRoom {
  lead_agent_id: string | null;
  version: number;
  members: LeadMember[];
}

/** The lead of a new room: the one sent, else for 2+ agents the default agent or the first. */
export function leadOf(body: Record<string, unknown>, agentIds: string[], defaultAgentId?: string) {
  if (typeof body.lead_agent_id === 'string') return body.lead_agent_id;
  if (agentIds.length < LEAD_MIN_MEMBERS) return null;
  return defaultAgentId && agentIds.includes(defaultAgentId) ? defaultAgentId : agentIds[0];
}

/** True when a PATCH clears the lead of a room with 2+ agents (409 `lead_required`). */
export function clearsRequiredLead(room: LeadRoom, body: Record<string, unknown>): boolean {
  const clears = 'lead_agent_id' in body && body.lead_agent_id === null;
  return clears && room.members.length >= LEAD_MIN_MEMBERS;
}

/**
 * The earliest-joined member (by joined_at, then agent id), the Platform's pick for a new lead.
 * @param members - the candidates.
 * @returns that member, or undefined when there is none.
 */
export function earliestMember<M extends LeadMember>(members: M[]): M | undefined {
  return [...members].sort(
    (a, b) => a.joined_at.localeCompare(b.joined_at) || a.agent_id.localeCompare(b.agent_id),
  )[0];
}

/**
 * Like the Platform after a member joins: a leadless room with 2+ agents is led by the default
 * agent when it is a member, else by the earliest-joined member, and its version goes up.
 * @param room - the room the member joined (changed in place).
 * @param defaultAgentId - the user's default agent, if any.
 */
export function fillLead(room: LeadRoom, defaultAgentId?: string): void {
  if (room.lead_agent_id !== null || room.members.length < LEAD_MIN_MEMBERS) return;
  const isDefault = room.members.some((m) => m.agent_id === defaultAgentId);
  const pick = isDefault ? defaultAgentId : earliestMember(room.members)?.agent_id;
  room.lead_agent_id = pick ?? null;
  room.version += 1;
}

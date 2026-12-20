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

export function leadOf(body: Record<string, unknown>, agentIds: string[], defaultAgentId?: string) {
  if (typeof body.lead_agent_id === 'string') return body.lead_agent_id;
  if (agentIds.length < LEAD_MIN_MEMBERS) return null;
  return defaultAgentId && agentIds.includes(defaultAgentId) ? defaultAgentId : agentIds[0];
}

export function clearsRequiredLead(room: LeadRoom, body: Record<string, unknown>): boolean {
  const clears = 'lead_agent_id' in body && body.lead_agent_id === null;
  return clears && room.members.length >= LEAD_MIN_MEMBERS;
}

export function earliestMember<M extends LeadMember>(members: M[]): M | undefined {
  return [...members].sort(
    (a, b) => a.joined_at.localeCompare(b.joined_at) || a.agent_id.localeCompare(b.agent_id),
  )[0];
}

export function fillLead(room: LeadRoom, defaultAgentId?: string): void {
  if (room.lead_agent_id !== null || room.members.length < LEAD_MIN_MEMBERS) return;
  const isDefault = room.members.some((m) => m.agent_id === defaultAgentId);
  const pick = isDefault ? defaultAgentId : earliestMember(room.members)?.agent_id;
  room.lead_agent_id = pick ?? null;
  room.version += 1;
}

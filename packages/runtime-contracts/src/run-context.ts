import type { OriginEntry } from './provenance.js';
import type { WorkItemState } from './work-item-events.js';

export interface WorkItemChange {
  itemId: string;
  rev: number;
  from: WorkItemState;
  to: WorkItemState;
  actorId: string;
  actorHandle?: string;
  at: string;
  refChanged?: boolean;
  handedOff?: boolean;
}

export interface RunContext {
  turns: RunContextTurn[];
  memoryItems: { kind: string; content: string; scope: string }[];
  threadGoal?: string;
  self?: { handle: string; title: string };
  teammates?: { id?: string; handle: string; title: string; description: string }[];
  roomMembers?: RoomMemberContext[];
  rooms?: { id: string; title: string }[];
  roomsPartial?: boolean;
  computerUnavailable?: boolean;
  computerGuidance?: boolean;
  webSearchNeedsKey?: boolean;
  webSearchUnavailable?: boolean;
  messaging?: boolean;
  delegation?: { handles: string[] };
  computer?: { isolated: boolean; sharedEnabled: boolean; rootEnabled?: boolean } | 'unknown';
  unattended?: boolean;
  guidance?: { key: string; text: string }[];
  skills?: {
    key: string;
    name: string;
    description: string;
    instructions?: string;
  }[];
  relevantSkills?: { key: string; name: string; description: string }[];
  skillsMore?: number;
  pinned?: { title: string; text: string; tainted: boolean }[];
  decisions?: { id: string; text: string; createdAt: string; taint: string[] }[];
  routineDelivery?: RoutineDeliveryContext;
  replySurface?: 'web' | 'channel';
  workItemsChanged?: WorkItemChange[];
  subAgent?: {
    depth: number;
    maxDepth: number;
    tools: { tool_id: string; actions: string[] }[];
    workspace?: { path: string; branch?: string };
  };
}

export interface RunContextTurn {
  role: string;
  text: string;
  createdAt: string;
  authorAgentId?: string;
  authorHandle?: string;
  taint?: string[];
  taintComplete?: boolean;
  origin?: OriginEntry[];
}

export interface RoomMemberContext {
  id?: string;
  handle: string;
  title: string;
  description: string;
  self?: boolean;
  lead?: boolean;
  busy?: string;
}

export type RoutineDeliveryContext =
  | { kind: 'chat'; threadId: string; routineId: string; routineName: string }
  | { kind: 'room'; threadId: string; roomId: string; routineId: string; routineName: string };

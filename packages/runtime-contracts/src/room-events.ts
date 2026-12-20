import { z } from 'zod';
import { ulid } from './ulid.js';

export interface RoomWakeCappedPayload {
  roomId: string;
  eventId: string;
  limit: number;
  droppedAgentIds: string[];
}

export interface RoomMentionIgnoredPayload {
  roomId: string;
  eventId: string;
  handle?: string;
  agentId?: string;
}

export interface RoomNoTargetPayload {
  roomId: string;
  eventId: string;
}

export interface RoomLeadChangedPayload {
  roomId: string;
  leadAgentId: string | null;
  previousLeadAgentId: string;
  reason: 'member_removed' | 'agent_deleted';
}

export interface WakeAbandonedPayload {
  subscriber: string;
  code: string;
  eventId: string;
  attempts: number;
  ageMs: number;
  threadId?: string;
  agentId?: string;
}

export const roomPausedPayloadSchema = z.object({
  roomId: ulid,
  threadId: ulid,
  correlationId: ulid,
  source: z.literal('user'),
});

export type RoomPausedPayload = z.infer<typeof roomPausedPayloadSchema>;

export const roomWakeHeldPayloadSchema = z.object({
  roomId: ulid,
  pauseId: ulid,
  sourceEventId: ulid,
  agentId: ulid,
});

export type RoomWakeHeldPayload = z.infer<typeof roomWakeHeldPayloadSchema>;

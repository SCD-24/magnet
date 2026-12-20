import type { ModelMessage, PendingToolUse, SpawnCall } from '@magnet/runtime-contracts';
import type { QuestionCall } from '../questions/tool.js';
import { questionSuspension, type Suspended } from './step-suspend.js';

export interface ResumeSpawns {
  spawns: SpawnCall[];
  questions: QuestionCall[];
}

export function resumeSpawns(): ResumeSpawns {
  return { spawns: [], questions: [] };
}

export function spawnSuspension(
  s: ResumeSpawns & { messages: ModelMessage[]; parked: PendingToolUse[] },
): Suspended | undefined {
  if (s.spawns.length === 0) return undefined;
  const state = { messages: s.messages, pending: s.parked };
  const none = { calls: [], messageCalls: [], approvalIds: [] };
  return { kind: 'delegations', ...none, spawnCalls: s.spawns, state };
}

export function questionResumeSuspension(
  s: ResumeSpawns & { messages: ModelMessage[]; parked: PendingToolUse[] },
): Suspended | undefined {
  const [question] = s.questions;
  return question === undefined ? undefined : questionSuspension(question, s.messages, s.parked);
}

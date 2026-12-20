import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

const MAX_INT32 = 2_147_483_647;

const MAX_USER_TEXT_CHARS = 1000;

const MAX_GROUP_NAME_CHARS = 200;

const int32 = z.number().int().min(0).max(MAX_INT32);

const counter = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const timestamp = Zod3DatetimeOffset;

const id = z.string().min(1);

export const BrainGroupKind = z.enum(['tool', 'program']);
export type BrainGroupKind = z.infer<typeof BrainGroupKind>;

export const BrainMode = z.enum(['off', 'shadow', 'on']);
export type BrainMode = z.infer<typeof BrainMode>;

export const BrainLessonState = z.enum(['candidate', 'active', 'strong', 'archived']);
export type BrainLessonState = z.infer<typeof BrainLessonState>;

export const BrainLessonGroup = z.object({
  kind: BrainGroupKind,
  name: z.string().min(1).max(MAX_GROUP_NAME_CHARS),
});
export type BrainLessonGroup = z.infer<typeof BrainLessonGroup>;

export const BrainLessonProvenance = z.object({
  task_count: int32,
  first_seen: timestamp,
  last_seen: timestamp,
  clean_evidence: z.boolean(),
  taint_only: z.boolean(),
});
export type BrainLessonProvenance = z.infer<typeof BrainLessonProvenance>;

export const BrainLesson = z.object({
  id,
  group: BrainLessonGroup,
  template: z.string(),
  worked: int32,
  failed: int32,
  tasks_seen: int32,
  last_used: timestamp.nullable(),
  state: BrainLessonState,
  pinned: z.boolean(),
  paused: z.boolean(),
  version: int32,
  provenance: BrainLessonProvenance,
});
export type BrainLesson = z.infer<typeof BrainLesson>;

export const BrainLessonGroupTotals = z.object({
  group: BrainLessonGroup,
  lesson_count: int32,
  worked: int32,
  failed: int32,
  paused: z.boolean(),
});
export type BrainLessonGroupTotals = z.infer<typeof BrainLessonGroupTotals>;

export const BrainLessonList = z.object({
  groups: z.array(BrainLessonGroupTotals),
  lessons: z.array(BrainLesson),
});
export type BrainLessonList = z.infer<typeof BrainLessonList>;

export const BrainLessonDetail = z.object({
  lesson: BrainLesson,
  task_ids: z.array(id),
});
export type BrainLessonDetail = z.infer<typeof BrainLessonDetail>;

export const BrainModeSetting = z.object({
  agent_id: id.nullable(),
  mode: BrainMode,
});
export type BrainModeSetting = z.infer<typeof BrainModeSetting>;

export const BrainModes = z.object({
  settings: z.array(BrainModeSetting),
});
export type BrainModes = z.infer<typeof BrainModes>;

export const BrainLessonStateCounts = z.object({
  candidate: int32,
  active: int32,
  strong: int32,
  archived: int32,
  deleted: int32,
});
export type BrainLessonStateCounts = z.infer<typeof BrainLessonStateCounts>;

export const BrainHealthComparison = z.object({
  with_lesson_tasks: counter,
  with_lesson_bad: counter,
  without_lesson_tasks: counter,
  without_lesson_bad: counter,
});
export type BrainHealthComparison = z.infer<typeof BrainHealthComparison>;

export const BrainStats = z.object({
  lessons_by_state: BrainLessonStateCounts,
  shadow_would_have_served: int32,
  recoveries_scored: int32,
  matched_own_recovery: int32,
  matched_own_recovery_rate: z.number().min(0).max(1).optional(),
  failures_avoided: counter.optional(),
  time_saved_ms: counter.optional(),
  lesson_tasks: counter.optional(),
  health: BrainHealthComparison.optional(),
  job_enabled: z.boolean().optional(),
  job_interval_ms: counter.optional(),
});
export type BrainStats = z.infer<typeof BrainStats>;

export const BrainPinLessonRequest = z
  .object({
    pinned: z.boolean(),
  })
  .strict();
export type BrainPinLessonRequest = z.infer<typeof BrainPinLessonRequest>;

export const BrainEditLessonRequest = z
  .object({
    user_text: z
      .string()
      .min(1)
      .max(MAX_USER_TEXT_CHARS)
      .refine((text) => text.trim() !== '', { error: 'user_text must not be blank' }),
    expected_version: int32,
  })
  .strict();
export type BrainEditLessonRequest = z.infer<typeof BrainEditLessonRequest>;

export const BrainGroupRequest = BrainLessonGroup.strict();
export type BrainGroupRequest = z.infer<typeof BrainGroupRequest>;

export const BrainGroupResponse = z.object({
  paused: z.boolean(),
});
export type BrainGroupResponse = z.infer<typeof BrainGroupResponse>;

export const BrainSetModeRequest = z
  .object({
    mode: BrainMode,
  })
  .strict();
export type BrainSetModeRequest = z.infer<typeof BrainSetModeRequest>;

export const BrainStartOverRequest = z
  .object({
    confirm_clear_deleted: z.boolean(),
  })
  .strict();
export type BrainStartOverRequest = z.infer<typeof BrainStartOverRequest>;

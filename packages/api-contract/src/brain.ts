import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

/** Largest count or version a brain response may carry; the proto fields are int32. */
const MAX_INT32 = 2_147_483_647;

/** Longest lesson text a user may write, in characters. */
const MAX_USER_TEXT_CHARS = 1000;

/** Longest tool or program name in a group reference, in characters. */
const MAX_GROUP_NAME_CHARS = 200;

const int32 = z.number().int().min(0).max(MAX_INT32);

/** A uint64 counter the server sends as a JSON number; it stays within the safe-integer range. */
const counter = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const timestamp = Zod3DatetimeOffset;

const id = z.string().min(1);

/** Whether a lesson is grouped by the tool it came from or by the program that ran it. */
export const BrainGroupKind = z.enum(['tool', 'program']);
/** Inferred type of {@link BrainGroupKind}. */
export type BrainGroupKind = z.infer<typeof BrainGroupKind>;

/** How the brain acts for an agent: `off` neither serves nor records, `shadow` records only, `on` serves. */
export const BrainMode = z.enum(['off', 'shadow', 'on']);
/** Inferred type of {@link BrainMode}. */
export type BrainMode = z.infer<typeof BrainMode>;

/** Lifecycle state of a lesson. */
export const BrainLessonState = z.enum(['candidate', 'active', 'strong', 'archived']);
/** Inferred type of {@link BrainLessonState}. */
export type BrainLessonState = z.infer<typeof BrainLessonState>;

/** The tool or program a lesson belongs to. */
export const BrainLessonGroup = z.object({
  kind: BrainGroupKind,
  name: z.string().min(1).max(MAX_GROUP_NAME_CHARS),
});
/** Inferred type of {@link BrainLessonGroup}. */
export type BrainLessonGroup = z.infer<typeof BrainLessonGroup>;

/** Where a lesson's evidence came from. Timestamps are RFC 3339. */
export const BrainLessonProvenance = z.object({
  task_count: int32,
  first_seen: timestamp,
  last_seen: timestamp,
  /** True when at least one task showed the lesson without tainted input. */
  clean_evidence: z.boolean(),
  /** True when every task that evidences the lesson carried taint. */
  taint_only: z.boolean(),
});
/** Inferred type of {@link BrainLessonProvenance}. */
export type BrainLessonProvenance = z.infer<typeof BrainLessonProvenance>;

/** One learned lesson as the user sees it. */
export const BrainLesson = z.object({
  id,
  group: BrainLessonGroup,
  /** Lesson text shown to the agent. It is built in code, not stored. */
  template: z.string(),
  worked: int32,
  failed: int32,
  tasks_seen: int32,
  /** RFC 3339 timestamp of the last use; null when the lesson was never used. */
  last_used: timestamp.nullable(),
  state: BrainLessonState,
  pinned: z.boolean(),
  /** True when the lesson's tool group or program group is paused. */
  paused: z.boolean(),
  version: int32,
  provenance: BrainLessonProvenance,
});
/** Inferred type of {@link BrainLesson}. */
export type BrainLesson = z.infer<typeof BrainLesson>;

/**
 * Lesson counts of one tool or program group. `paused` is true only when this group itself is
 * paused, not when one of its lessons' other group is.
 */
export const BrainLessonGroupTotals = z.object({
  group: BrainLessonGroup,
  lesson_count: int32,
  worked: int32,
  failed: int32,
  paused: z.boolean(),
});
/** Inferred type of {@link BrainLessonGroupTotals}. */
export type BrainLessonGroupTotals = z.infer<typeof BrainLessonGroupTotals>;

/** Response of `GET /v1/me/brain/lessons`: the lessons and their group totals. */
export const BrainLessonList = z.object({
  groups: z.array(BrainLessonGroupTotals),
  lessons: z.array(BrainLesson),
});
/** Inferred type of {@link BrainLessonList}. */
export type BrainLessonList = z.infer<typeof BrainLessonList>;

/** Response of `GET /v1/me/brain/lessons/{id}`: one lesson and the tasks that evidence it. */
export const BrainLessonDetail = z.object({
  lesson: BrainLesson,
  task_ids: z.array(id),
});
/** Inferred type of {@link BrainLessonDetail}. */
export type BrainLessonDetail = z.infer<typeof BrainLessonDetail>;

/** One mode setting. A null `agent_id` is the user's default mode. */
export const BrainModeSetting = z.object({
  agent_id: id.nullable(),
  mode: BrainMode,
});
/** Inferred type of {@link BrainModeSetting}. */
export type BrainModeSetting = z.infer<typeof BrainModeSetting>;

/** Response of `GET /v1/me/brain/modes`: the user's default mode and any per-agent overrides. */
export const BrainModes = z.object({
  settings: z.array(BrainModeSetting),
});
/** Inferred type of {@link BrainModes}. */
export type BrainModes = z.infer<typeof BrainModes>;

/** Lesson counts by state; `deleted` counts tombstoned lessons. */
export const BrainLessonStateCounts = z.object({
  candidate: int32,
  active: int32,
  strong: int32,
  archived: int32,
  deleted: int32,
});
/** Inferred type of {@link BrainLessonStateCounts}. */
export type BrainLessonStateCounts = z.infer<typeof BrainLessonStateCounts>;

/** Task health with and without a served lesson; a task is bad when it failed or was corrected. */
export const BrainHealthComparison = z.object({
  with_lesson_tasks: counter,
  with_lesson_bad: counter,
  without_lesson_tasks: counter,
  without_lesson_bad: counter,
});
/** Inferred type of {@link BrainHealthComparison}. */
export type BrainHealthComparison = z.infer<typeof BrainHealthComparison>;

/**
 * Response of `GET /v1/me/brain/stats`. `matched_own_recovery_rate` is absent when no served
 * lesson has been scored yet; the impact fields (`failures_avoided` onward) are absent when the
 * server has not computed them.
 */
export const BrainStats = z.object({
  lessons_by_state: BrainLessonStateCounts,
  /** Lessons recorded in shadow mode as served. */
  shadow_would_have_served: int32,
  /** Served lessons whose own-recovery match was decided. */
  recoveries_scored: int32,
  /** Scored served lessons that matched the agent's own recovery. */
  matched_own_recovery: int32,
  matched_own_recovery_rate: z.number().min(0).max(1).optional(),
  /** Failures avoided by served lessons. */
  failures_avoided: counter.optional(),
  /** Estimated time saved by served lessons, in milliseconds. */
  time_saved_ms: counter.optional(),
  /** Tasks that were served at least one lesson. */
  lesson_tasks: counter.optional(),
  health: BrainHealthComparison.optional(),
  /** Whether the learning job is enabled; absent when the server did not report it. */
  job_enabled: z.boolean().optional(),
  /** Interval of the learning job in milliseconds; absent when the server did not report it. */
  job_interval_ms: counter.optional(),
});
/** Inferred type of {@link BrainStats}. */
export type BrainStats = z.infer<typeof BrainStats>;

/** Body of `PUT /v1/me/brain/lessons/{id}/pin`. */
export const BrainPinLessonRequest = z
  .object({
    pinned: z.boolean(),
  })
  .strict();
/** Inferred type of {@link BrainPinLessonRequest}. */
export type BrainPinLessonRequest = z.infer<typeof BrainPinLessonRequest>;

/**
 * Body of `PATCH /v1/me/brain/lessons/{id}`. `expected_version` is the lesson's version the
 * client saw; a stale one is refused with 409.
 */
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
/** Inferred type of {@link BrainEditLessonRequest}. */
export type BrainEditLessonRequest = z.infer<typeof BrainEditLessonRequest>;

/** Body of the group pause and delete calls: one tool or program. */
export const BrainGroupRequest = BrainLessonGroup.strict();
/** Inferred type of {@link BrainGroupRequest}. */
export type BrainGroupRequest = z.infer<typeof BrainGroupRequest>;

/**
 * Response of `POST /v1/me/brain/groups/{kind}/{name}/pause` and `.../delete`. `paused` is the
 * group's state after the call; a delete always answers false.
 */
export const BrainGroupResponse = z.object({
  paused: z.boolean(),
});
/** Inferred type of {@link BrainGroupResponse}. */
export type BrainGroupResponse = z.infer<typeof BrainGroupResponse>;

/** Body of `PUT /v1/me/brain/agents/{id}/mode`. */
export const BrainSetModeRequest = z
  .object({
    mode: BrainMode,
  })
  .strict();
/** Inferred type of {@link BrainSetModeRequest}. */
export type BrainSetModeRequest = z.infer<typeof BrainSetModeRequest>;

/**
 * Body of the start-over call. `confirm_clear_deleted` must be true to also clear the
 * tombstones of deleted lessons.
 */
export const BrainStartOverRequest = z
  .object({
    confirm_clear_deleted: z.boolean(),
  })
  .strict();
/** Inferred type of {@link BrainStartOverRequest}. */
export type BrainStartOverRequest = z.infer<typeof BrainStartOverRequest>;

import type {
  BrainGroupKind,
  BrainLesson,
  BrainLessonGroupTotals,
  BrainStats,
} from '@magnet/api-contract';
import { GroupKind } from '@magnet/guard-proto';
import type { Lesson, LessonGroupTotals, StatsResponse } from '@magnet/guard-proto';

export const KIND_FROM_NAME: Record<BrainGroupKind, GroupKind> = {
  tool: GroupKind.TOOL,
  program: GroupKind.PROGRAM,
};

export const inverse = <K extends string, V extends number>(m: Record<K, V>): Map<V, K> =>
  new Map((Object.entries(m) as [K, V][]).map(([k, v]) => [v, k]));

const KIND_TO_NAME = inverse(KIND_FROM_NAME);

const group = (g: { kind: GroupKind; name: string } | undefined): BrainLesson['group'] => ({
  kind: KIND_TO_NAME.get(g?.kind ?? GroupKind.UNSPECIFIED) ?? 'tool',
  name: g?.name ?? '',
});

export function toLessonJson(l: Lesson): BrainLesson {
  const p = l.provenance;
  return {
    id: l.id,
    group: group(l.group),
    template: l.template,
    worked: l.worked,
    failed: l.failed,
    tasks_seen: l.tasksSeen,
    last_used: l.lastUsed === '' ? null : l.lastUsed,
    state: l.state as BrainLesson['state'],
    pinned: l.pinned,
    paused: l.paused,
    version: l.version,
    provenance: {
      task_count: p?.taskCount ?? 0,
      first_seen: p?.firstSeen ?? '',
      last_seen: p?.lastSeen ?? '',
      clean_evidence: p?.cleanEvidence ?? false,
      taint_only: p?.taintOnly ?? false,
    },
  };
}

export const toTotalsJson = (t: LessonGroupTotals): BrainLessonGroupTotals => ({
  group: group(t.group),
  lesson_count: t.lessonCount,
  worked: t.worked,
  failed: t.failed,
  paused: t.paused,
});

export function toStatsJson(s: StatsResponse): BrainStats {
  const c = s.lessonsByState;
  return {
    lessons_by_state: {
      candidate: c?.candidate ?? 0,
      active: c?.active ?? 0,
      strong: c?.strong ?? 0,
      archived: c?.archived ?? 0,
      deleted: c?.deleted ?? 0,
    },
    shadow_would_have_served: s.shadowWouldHaveServed,
    recoveries_scored: s.recoveriesScored,
    matched_own_recovery: s.matchedOwnRecovery,
    ...(s.matchedOwnRecoveryRate === undefined
      ? {}
      : { matched_own_recovery_rate: s.matchedOwnRecoveryRate }),
    ...impactJson(s),
    ...(s.jobEnabled === undefined ? {} : { job_enabled: s.jobEnabled }),
    ...(s.jobIntervalMs === undefined ? {} : { job_interval_ms: Number(s.jobIntervalMs) }),
  };
}

function impactJson(s: StatsResponse): Partial<BrainStats> {
  const h = s.health;
  return {
    ...(s.failuresAvoided === undefined ? {} : { failures_avoided: Number(s.failuresAvoided) }),
    ...(s.timeSavedMs === undefined ? {} : { time_saved_ms: Number(s.timeSavedMs) }),
    ...(s.lessonTasks === undefined ? {} : { lesson_tasks: Number(s.lessonTasks) }),
    ...(h === undefined
      ? {}
      : {
          health: {
            with_lesson_tasks: Number(h.withLessonTasks),
            with_lesson_bad: Number(h.withLessonBad),
            without_lesson_tasks: Number(h.withoutLessonTasks),
            without_lesson_bad: Number(h.withoutLessonBad),
          },
        }),
  };
}

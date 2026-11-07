import type {
  BrainLesson,
  BrainLessonGroup,
  BrainLessonGroupTotals,
  BrainLessonList,
} from '@magnet/api-contract';
import { useRef, useState } from 'react';
import type { Context } from './brainState';
import { LessonCard } from './LessonCard';

interface GroupProps {
  index: number;
  totals: BrainLessonGroupTotals;
  lessons: BrainLesson[];
  ctx: Context;
}

const sameGroup = (a: BrainLessonGroup, b: BrainLessonGroup): boolean =>
  a.kind === b.kind && a.name === b.name;

function LessonRow({ lesson, ctx }: { lesson: BrainLesson; ctx: Context }) {
  const { api, brain, page } = ctx;
  const save = (text: string): Promise<void> =>
    brain.run(() =>
      api.editLesson(lesson.id, { user_text: text, expected_version: lesson.version }),
    );
  return (
    <LessonCard
      lesson={lesson}
      onPin={(pinned) => brain.run(() => api.pinLesson(lesson.id, pinned))}
      onEdit={save}
      onDelete={() => page.setConfirming({ lesson })}
      onReload={() => void brain.load(true)}
    />
  );
}

/** Click handler of the Pause/Resume button: one toggle call, then a line saying which way it went. */
function usePauseToggle(group: BrainLessonGroup, paused: boolean, ctx: Context) {
  const { api, brain, page } = ctx;
  const flight = useRef(false);
  const [busy, setBusy] = useState(false);
  const toggle = async (): Promise<void> => {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    let now = paused;
    const call = (): Promise<void> =>
      brain.run(async () => {
        now = (await api.pauseGroup(group)).paused;
      });
    try {
      await page.attempt(call, () => `${group.name} was ${now ? 'paused' : 'resumed'}.`);
    } finally {
      flight.current = false;
      setBusy(false);
    }
  };
  return { busy, toggle: () => void toggle() };
}

interface GroupActionsProps {
  group: BrainLessonGroup;
  paused: boolean;
  ctx: Context;
}

interface ActionButtonProps {
  label: string;
  text: string;
  busy: boolean;
  onClick: () => void;
}

function ActionButton({ label, text, busy, onClick }: ActionButtonProps) {
  return (
    <button
      type="button"
      className="button button-sm"
      aria-label={label}
      disabled={busy}
      aria-busy={busy}
      onClick={onClick}
    >
      {text}
    </button>
  );
}

/** Pause or Resume, and delete, for one tool or program; delete asks first. */
function GroupActions({ group, paused, ctx }: GroupActionsProps) {
  const verb = paused ? 'Resume' : 'Pause';
  const { busy, toggle } = usePauseToggle(group, paused, ctx);
  return (
    <div className="app-actions">
      <ActionButton
        label={`${verb} group ${group.name}`}
        text={`${verb} group`}
        busy={busy}
        onClick={toggle}
      />
      <ActionButton
        label={`Delete group ${group.name}`}
        text="Delete group"
        busy={busy}
        onClick={() => ctx.page.setConfirming({ group })}
      />
    </div>
  );
}

function GroupSection({ index, totals, lessons, ctx }: GroupProps) {
  const { group } = totals;
  const { paused } = totals;
  const headingId = `brain-group-${group.kind}-${index}`;
  return (
    <section className="agents-page-section" aria-labelledby={headingId}>
      <h3 id={headingId} className="agents-page-heading">
        {group.name}
        {paused && <span className="system-badge">Paused</span>}
      </h3>
      <p className="system-description">
        {totals.lesson_count} {totals.lesson_count === 1 ? 'lesson' : 'lessons'}, {totals.worked}{' '}
        worked, {totals.failed} failed
      </p>
      <GroupActions group={group} paused={paused} ctx={ctx} />
      {lessons.length === 0 && <p className="system-description">No lessons</p>}
      <ul className="agents-page-list">
        {lessons.map((lesson) => (
          <LessonRow key={lesson.id} lesson={lesson} ctx={ctx} />
        ))}
      </ul>
    </section>
  );
}

/** Props of Groups. */
export interface GroupsProps {
  heading: string;
  kind: BrainLessonGroup['kind'];
  list: BrainLessonList;
  ctx: Context;
}

/**
 * The groups of one kind (tools or programs), each with its totals, actions and lessons.
 * @param props - the heading, the kind, the listing and the page context.
 * @returns the section.
 */
export function Groups({ heading, kind, list, ctx }: GroupsProps) {
  const groups = list.groups.filter((totals) => totals.group.kind === kind);
  const headingId = `brain-${kind}-groups`;
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="agents-page-heading">
        {heading}
      </h2>
      {groups.length === 0 && <p className="system-description">No lessons yet.</p>}
      {groups.map((totals, index) => (
        <GroupSection
          index={index}
          key={totals.group.name}
          totals={totals}
          lessons={list.lessons.filter((lesson) => sameGroup(lesson.group, totals.group))}
          ctx={ctx}
        />
      ))}
    </section>
  );
}

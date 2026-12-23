import type { BrainGroupKind, BrainLesson } from '@magnet/api-contract';
import { useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { ApiError } from '../api';
import { EditForm, FocusLessonContext, PinConfirm, ProblemNote, Provenance } from './LessonCard';
import { successRate, type LessonGroupsMeta } from './lessonExplorer';

const COUNT = new Intl.NumberFormat('en-US');
const LONG_TEMPLATE_CHARS = 180;
const HEALTH_LOW_THRESHOLD = 60;
const HEALTH_MED_THRESHOLD = 85;

type View = 'idle' | 'pin' | 'edit';
type Problem = 'none' | 'conflict' | 'failed';

export interface LessonRowProps {
  lesson: BrainLesson;
  groupsMeta?: LessonGroupsMeta;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  onSelectGroup?: (group: { kind: BrainGroupKind; name: string }) => void;
  onPin: (pinned: boolean) => Promise<void>;
  onEdit: (text: string) => Promise<void>;
  onDelete: () => void;
  onReload: () => void;
}

const day = (iso: string): string => iso.split('T')[0] ?? iso;

function useAction(setView: (view: View) => void) {
  const [problem, setProblem] = useState<Problem>('none');
  const [busy, setBusy] = useState(false);
  const attempt = async (run: () => Promise<void>, next: View): Promise<void> => {
    setBusy(true);
    setProblem('none');
    try {
      await run();
      setView(next);
    } catch (error) {
      const conflict = error instanceof ApiError && error.reason === 'version_conflict';
      setProblem(conflict ? 'conflict' : 'failed');
    } finally {
      setBusy(false);
    }
  };
  return { problem, setProblem, busy, attempt };
}

function useFocusWhenAsked(
  lessonId: string,
  heading: RefObject<HTMLElement | null>,
  onFocus: () => void,
): void {
  const asked = useContext(FocusLessonContext) === lessonId;
  useEffect(() => {
    if (!asked || !heading.current) return;
    onFocus();
    heading.current.focus();
    (heading.current.scrollIntoView as ((arg?: ScrollIntoViewOptions) => void) | undefined)?.call(
      heading.current,
      { block: 'center' },
    );
  }, [asked, heading, onFocus]);
}

function useRefocusOnClose(
  view: View,
  pinBtn: RefObject<HTMLButtonElement | null>,
  editBtn: RefObject<HTMLButtonElement | null>,
): void {
  const before = useRef(view);
  useEffect(() => {
    if (view === 'idle') {
      if (before.current === 'pin') pinBtn.current?.focus();
      else if (before.current === 'edit') editBtn.current?.focus();
    }
    before.current = view;
  }, [view, pinBtn, editBtn]);
}

function Metrics({ lesson }: { lesson: BrainLesson }) {
  const rate = successRate(lesson.worked, lesson.failed);
  const used = lesson.last_used === null ? 'never' : day(lesson.last_used);
  const tone =
    rate === null
      ? 'none'
      : rate < HEALTH_LOW_THRESHOLD
        ? 'low'
        : rate < HEALTH_MED_THRESHOLD
          ? 'mid'
          : 'high';
  return (
    <div className="brain-lesson-metrics">
      <div className="brain-lesson-score">
        <span>
          {`Worked ${COUNT.format(lesson.worked)}, failed ${COUNT.format(lesson.failed)}`}
          {rate !== null && ` (${rate}%)`}
        </span>
        {rate !== null && (
          <span className="brain-health-bar" aria-hidden="true">
            <span
              className="brain-health-bar-fill"
              data-tone={tone}
              style={{ width: `${rate}%` }}
            />
          </span>
        )}
      </div>
      <span className="brain-lesson-sub">
        {`Seen in ${COUNT.format(lesson.tasks_seen)} tasks · Last used: ${used}`}
      </span>
    </div>
  );
}

function GroupBadges({
  lesson,
  meta,
  onSelectGroup,
}: {
  lesson: BrainLesson;
  meta?: LessonGroupsMeta;
  onSelectGroup?: (group: { kind: BrainGroupKind; name: string }) => void;
}) {
  const entries: Array<{ kind: BrainGroupKind; name: string }> = [];
  if (meta?.tool) entries.push({ kind: 'tool', name: meta.tool });
  if (meta?.program) entries.push({ kind: 'program', name: meta.program });
  if (entries.length === 0) entries.push(lesson.group);
  return (
    <>
      {entries.map((entry) =>
        onSelectGroup ? (
          <button
            key={`${entry.kind}:${entry.name}`}
            type="button"
            className="brain-pill brain-pill-link"
            onClick={() => onSelectGroup(entry)}
          >
            {entry.name}
          </button>
        ) : (
          <span key={`${entry.kind}:${entry.name}`} className="brain-pill brain-pill-muted">
            {entry.name}
          </span>
        ),
      )}
    </>
  );
}

function LessonBadges({
  lesson,
  meta,
  onSelectGroup,
}: {
  lesson: BrainLesson;
  meta?: LessonGroupsMeta;
  onSelectGroup?: (group: { kind: BrainGroupKind; name: string }) => void;
}) {
  return (
    <div className="brain-lesson-badges">
      <span className="brain-pill" data-state={lesson.state}>
        {lesson.state}
      </span>
      {lesson.pinned && <span className="brain-pill brain-pill-accent">Pinned</span>}
      {lesson.paused && <span className="brain-pill brain-pill-muted">Paused</span>}
      {lesson.provenance.taint_only && (
        <span className="brain-pill brain-pill-warn">Taint only</span>
      )}
      <GroupBadges lesson={lesson} meta={meta} onSelectGroup={onSelectGroup} />
    </div>
  );
}

interface RowActionsProps extends LessonRowProps {
  expanded: boolean;
  onToggleExpand: () => void;
}

function IdleActionButtons({
  lesson,
  expanded,
  busy,
  pinBtn,
  editBtn,
  onToggleExpand,
  onPin,
  onEdit,
  onDelete,
}: {
  lesson: BrainLesson;
  expanded: boolean;
  busy: boolean;
  pinBtn: RefObject<HTMLButtonElement | null>;
  editBtn: RefObject<HTMLButtonElement | null>;
  onToggleExpand: () => void;
  onPin: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="app-actions brain-lesson-actions">
      <button
        type="button"
        className="button button-sm"
        aria-expanded={expanded}
        onClick={onToggleExpand}
      >
        {expanded ? 'Hide details' : 'Details'}
      </button>
      <button
        ref={pinBtn}
        type="button"
        className="button button-sm"
        disabled={busy}
        onClick={onPin}
      >
        {lesson.pinned ? 'Unpin' : 'Pin'}
      </button>
      <button ref={editBtn} type="button" className="button button-sm" onClick={onEdit}>
        Edit
      </button>
      <button type="button" className="button button-sm" onClick={onDelete}>
        Delete
      </button>
    </div>
  );
}

function RowActions(props: RowActionsProps) {
  const { lesson, expanded, onToggleExpand } = props;
  const [view, setView] = useState<View>('idle');
  const { problem, setProblem, busy, attempt } = useAction(setView);
  const pinBtn = useRef<HTMLButtonElement>(null);
  const editBtn = useRef<HTMLButtonElement>(null);
  useRefocusOnClose(view, pinBtn, editBtn);
  const close = (): void => {
    setProblem('none');
    setView('idle');
  };
  const reload = (): void => {
    close();
    props.onReload();
  };
  const run = (action: () => Promise<void>): void => void attempt(action, 'idle');
  const pin = (): void => (lesson.pinned ? run(() => props.onPin(false)) : setView('pin'));
  return (
    <div className="brain-lesson-controls">
      {view === 'pin' && (
        <PinConfirm
          lesson={lesson}
          busy={busy}
          onConfirm={() => run(() => props.onPin(true))}
          onCancel={close}
        />
      )}
      {view === 'edit' && (
        <EditForm
          lesson={lesson}
          busy={busy}
          onSave={(text) => run(() => props.onEdit(text))}
          onCancel={close}
        />
      )}
      {view === 'idle' && (
        <IdleActionButtons
          {...{ lesson, expanded, busy, pinBtn, editBtn, onToggleExpand }}
          onPin={pin}
          onEdit={() => setView('edit')}
          onDelete={props.onDelete}
        />
      )}
      <ProblemNote problem={problem} onReload={reload} />
    </div>
  );
}

export function LessonRow(props: LessonRowProps) {
  const { lesson, groupsMeta, selected, onToggleSelect, onSelectGroup } = props;
  const [expanded, setExpanded] = useState(false);
  const headingId = `lesson-${lesson.id}`;
  const heading = useRef<HTMLHeadingElement>(null);
  const expand = useRef(() => setExpanded(true)).current;
  useFocusWhenAsked(lesson.id, heading, expand);
  const isLong = lesson.template.length > LONG_TEMPLATE_CHARS;
  return (
    <li className="brain-lesson-item" data-selected={selected ? 'true' : undefined}>
      <section className="brain-lesson-row" aria-labelledby={headingId}>
        <label className="brain-lesson-check">
          <input
            type="checkbox"
            checked={selected}
            aria-label={`Select lesson: ${lesson.template}`}
            onChange={() => onToggleSelect(lesson.id)}
          />
        </label>
        <div className="brain-lesson-body">
          <div className="brain-lesson-main">
            <div className="brain-lesson-text-col">
              <h4
                id={headingId}
                ref={heading}
                tabIndex={-1}
                className={
                  expanded || !isLong
                    ? 'brain-lesson-title'
                    : 'brain-lesson-title brain-lesson-title-clamped'
                }
              >
                {lesson.template}
              </h4>
              <LessonBadges lesson={lesson} meta={groupsMeta} onSelectGroup={onSelectGroup} />
            </div>
            <Metrics lesson={lesson} />
          </div>
          {expanded && (
            <div className="brain-lesson-provenance">
              <Provenance lesson={lesson} />
            </div>
          )}
          <RowActions
            {...props}
            expanded={expanded}
            onToggleExpand={() => setExpanded((open) => !open)}
          />
        </div>
      </section>
    </li>
  );
}

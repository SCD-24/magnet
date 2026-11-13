import type { BrainLesson } from '@magnet/api-contract';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import { ApiError } from '../api';

/** Longest lesson text the server accepts, in characters (the api-contract limit). */
const LESSON_TEXT_MAX = 1000;
const EDIT_ROWS = 4;

/** Shown when a save is refused because the lesson changed since the page loaded it. */
export const CONFLICT_TEXT = 'This lesson changed elsewhere. Reload to see the latest version.';
/** Shown when pinning or saving fails for any other reason. */
export const FAILED_TEXT = 'Could not save the change. Try again.';

/** Props of LessonCard. */
export interface LessonCardProps {
  lesson: BrainLesson;
  /** Pins or unpins the lesson; rejects when the call fails. */
  onPin: (pinned: boolean) => Promise<void>;
  /** Saves the user's text with the lesson's version; rejects when the call fails. */
  onEdit: (text: string) => Promise<void>;
  /** Asks to delete the lesson; the page confirms first. */
  onDelete: () => void;
  /** Reloads the lessons, e.g. after a conflict. */
  onReload: () => void;
}

/** The id of the lesson the page was asked to open; its card takes focus and scrolls into view. */
export const FocusLessonContext = createContext<string | null>(null);

type View = 'idle' | 'pin' | 'edit';
type Problem = 'none' | 'conflict' | 'failed';

const day = (iso: string): string => iso.split('T')[0] ?? iso;

/** The words for what the lesson's evidence was, clean or tainted. */
export function evidenceText(lesson: BrainLesson): string {
  const { taint_only: taintOnly, clean_evidence: clean } = lesson.provenance;
  if (taintOnly) return 'Taint only: every task that showed this lesson had tainted input.';
  return clean
    ? 'Clean evidence: at least one task showed this lesson without tainted input.'
    : 'No clean evidence yet.';
}

/** Runs one card action; a failure keeps the card in its view and records the problem. */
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

/** Moves focus to `ref` once, when its element appears. */
function useFocusOnMount(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => ref.current?.focus(), [ref]);
}

/** Scrolls the card's heading into view and focuses it when the page asks for this lesson. */
function useFocusWhenAsked(lessonId: string, heading: RefObject<HTMLElement | null>): void {
  const asked = useContext(FocusLessonContext) === lessonId;
  useEffect(() => {
    if (!asked || !heading.current) return;
    heading.current.focus();
    // jsdom and old browsers have no scrollIntoView.
    (heading.current.scrollIntoView as ((arg?: ScrollIntoViewOptions) => void) | undefined)?.call(
      heading.current,
      { block: 'center' },
    );
  }, [asked, heading]);
}

interface PinConfirmProps {
  lesson: BrainLesson;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function Provenance({ lesson }: { lesson: BrainLesson }) {
  const { task_count: tasks, first_seen: first, last_seen: last } = lesson.provenance;
  return (
    <>
      <p className="system-description">
        Seen in {tasks} {tasks === 1 ? 'task' : 'tasks'}. First seen {day(first)}. Last seen{' '}
        {day(last)}.
      </p>
      <p className="system-description">{evidenceText(lesson)}</p>
    </>
  );
}

/** What the lesson rests on, shown before the user confirms pinning it. */
function PinConfirm({ lesson, busy, onConfirm, onCancel }: PinConfirmProps) {
  const panel = useRef<HTMLDivElement>(null);
  useFocusOnMount(panel);
  const headingId = `lesson-pin-${lesson.id}`;
  return (
    <div role="group" aria-labelledby={headingId} ref={panel} tabIndex={-1}>
      <p id={headingId}>
        <strong>Check the evidence before you pin this lesson.</strong>
      </p>
      <Provenance lesson={lesson} />
      <div className="app-actions">
        <button type="button" className="button button-sm" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="button button-sm" disabled={busy} onClick={onConfirm}>
          Pin lesson
        </button>
      </div>
    </div>
  );
}

interface EditFormProps {
  lesson: BrainLesson;
  busy: boolean;
  onSave: (text: string) => void;
  onCancel: () => void;
}

interface TextFieldProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
}

function TextField({ id, value, onChange }: TextFieldProps) {
  const box = useRef<HTMLTextAreaElement>(null);
  useFocusOnMount(box);
  return (
    <>
      <label htmlFor={id}>Lesson text</label>
      <textarea
        id={id}
        ref={box}
        rows={EDIT_ROWS}
        maxLength={LESSON_TEXT_MAX}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </>
  );
}

/** Labelled text box that saves the user's text of the lesson. */
function EditForm({ lesson, busy, onSave, onCancel }: EditFormProps) {
  const [text, setText] = useState(lesson.template);
  const blank = text.trim() === '';
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!blank && !busy) onSave(text);
  };
  return (
    <form className="field" onSubmit={submit} aria-busy={busy}>
      <TextField id={`lesson-text-${lesson.id}`} value={text} onChange={setText} />
      <div className="app-actions">
        <button type="button" className="button button-sm" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="button button-sm" disabled={busy || blank}>
          Save
        </button>
      </div>
    </form>
  );
}

function Facts({ lesson }: { lesson: BrainLesson }) {
  const used = lesson.last_used === null ? 'never' : day(lesson.last_used);
  return (
    <p className="system-description">
      Worked {lesson.worked}, failed {lesson.failed}, seen in {lesson.tasks_seen} tasks. Last used:{' '}
      {used}.
    </p>
  );
}

function ProblemNote({ problem, onReload }: { problem: Problem; onReload: () => void }) {
  return (
    <div role="alert" className="field-error">
      {problem === 'conflict' && (
        <>
          <p>{CONFLICT_TEXT}</p>
          <button type="button" className="button button-sm" onClick={onReload}>
            Reload
          </button>
        </>
      )}
      {problem === 'failed' && <p>{FAILED_TEXT}</p>}
    </div>
  );
}

interface ActionsProps {
  lesson: BrainLesson;
  busy: boolean;
  onPin: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

function Actions({ lesson, busy, onPin, onEdit, onDelete }: ActionsProps) {
  return (
    <div className="app-actions">
      <button type="button" className="button button-sm" disabled={busy} onClick={onPin}>
        {lesson.pinned ? 'Unpin' : 'Pin'}
      </button>
      <button type="button" className="button button-sm" onClick={onEdit}>
        Edit
      </button>
      <button type="button" className="button button-sm" onClick={onDelete}>
        Delete
      </button>
    </div>
  );
}

/** Returns focus to the card's first button when a pin or edit view closes. */
function useRefocusOnClose(view: View, root: RefObject<HTMLElement | null>): void {
  const before = useRef(view);
  useEffect(() => {
    if (before.current !== 'idle' && view === 'idle')
      root.current?.querySelector('button')?.focus();
    before.current = view;
  }, [view, root]);
}

interface ViewProps extends LessonCardProps {
  view: View;
  busy: boolean;
  setView: (view: View) => void;
  attempt: (run: () => Promise<void>) => void;
  close: () => void;
}

/** The action row; Pin opens the evidence check, Unpin acts at once. */
function IdleActions(props: ViewProps) {
  const { lesson, busy, setView, attempt } = props;
  const pin = (): void => (lesson.pinned ? attempt(() => props.onPin(false)) : setView('pin'));
  return (
    <Actions
      lesson={lesson}
      busy={busy}
      onPin={pin}
      onEdit={() => setView('edit')}
      onDelete={props.onDelete}
    />
  );
}

/** The part of the card that changes: the action row, the pin confirmation or the edit form. */
function ActiveView(props: ViewProps) {
  const { lesson, view, busy, attempt, close } = props;
  if (view === 'pin') {
    return (
      <PinConfirm
        lesson={lesson}
        busy={busy}
        onConfirm={() => attempt(() => props.onPin(true))}
        onCancel={close}
      />
    );
  }
  if (view === 'edit') {
    return (
      <EditForm
        lesson={lesson}
        busy={busy}
        onSave={(text) => attempt(() => props.onEdit(text))}
        onCancel={close}
      />
    );
  }
  return <IdleActions {...props} />;
}

function CardViews(props: LessonCardProps) {
  const [view, setView] = useState<View>('idle');
  const { problem, setProblem, busy, attempt } = useAction(setView);
  const root = useRef<HTMLDivElement>(null);
  useRefocusOnClose(view, root);
  const close = (): void => {
    setProblem('none');
    setView('idle');
  };
  const reload = (): void => {
    close();
    props.onReload();
  };
  const run = (action: () => Promise<void>): void => void attempt(action, 'idle');
  return (
    <div ref={root}>
      <ActiveView {...props} {...{ view, busy, setView, close }} attempt={run} />
      <ProblemNote problem={problem} onReload={reload} />
    </div>
  );
}

/**
 * Card of one lesson: its text, state and counts, with pin (provenance shown before it is
 * confirmed), edit (a changed-elsewhere message on a stale version) and delete.
 * @param props - the lesson and its actions.
 * @returns the card.
 */
export function LessonCard(props: LessonCardProps) {
  const { lesson } = props;
  const headingId = `lesson-${lesson.id}`;
  const heading = useRef<HTMLHeadingElement>(null);
  useFocusWhenAsked(lesson.id, heading);
  return (
    <li>
      <section className="system-card" aria-labelledby={headingId}>
        <h4 id={headingId} ref={heading} tabIndex={-1} className="system-card-title">
          {lesson.template} <span className="system-badge">{lesson.state}</span>
          {lesson.pinned && <span className="system-badge">Pinned</span>}
          {lesson.paused && <span className="system-badge">Paused</span>}
        </h4>
        <Facts lesson={lesson} />
        <CardViews {...props} />
      </section>
    </li>
  );
}

import type { BrainLesson } from '@magnet/api-contract';
import { createContext, useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';

export const LESSON_TEXT_MAX = 1000;
const EDIT_ROWS = 4;

export const CONFLICT_TEXT = 'This lesson changed elsewhere. Reload to see the latest version.';
export const FAILED_TEXT = 'Could not save the change. Try again.';

export const FocusLessonContext = createContext<string | null>(null);

type Problem = 'none' | 'conflict' | 'failed';

const day = (iso: string): string => iso.split('T')[0] ?? iso;

export function evidenceText(lesson: BrainLesson): string {
  const { taint_only: taintOnly, clean_evidence: clean } = lesson.provenance;
  if (taintOnly) return 'Taint only: every task that showed this lesson had tainted input.';
  return clean
    ? 'Clean evidence: at least one task showed this lesson without tainted input.'
    : 'No clean evidence yet.';
}

function useFocusOnMount(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => ref.current?.focus(), [ref]);
}

interface PinConfirmProps {
  lesson: BrainLesson;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function Provenance({ lesson }: { lesson: BrainLesson }) {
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

export function PinConfirm({ lesson, busy, onConfirm, onCancel }: PinConfirmProps) {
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

export function EditForm({ lesson, busy, onSave, onCancel }: EditFormProps) {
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

export function ProblemNote({ problem, onReload }: { problem: Problem; onReload: () => void }) {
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

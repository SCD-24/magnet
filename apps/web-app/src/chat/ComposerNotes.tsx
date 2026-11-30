import { useEffect, useRef, useState } from 'react';
import { FILES_BLOCKED_ID, type FilesBlockNote } from './filesBlock';
import type { LengthNote } from './messageLimit';
import type { PasteNote } from './pasteText';

/** Id of the no-mention warning, which describes the message box. */
export const HINT_ID = 'composer-no-mention';
/** Id of the over-limit reason, which describes the message box. */
export const LIMIT_ID = 'composer-limit';
/** Pause that makes a screen reader read the same live text again. */
const REANNOUNCE_MS = 50;

/**
 * The keyboard hint, or the no-mention warning in its place.
 * @param props - the warning, if any, and whether Send now is offered.
 * @returns the hint line.
 */
export function Hint({ warning, sendNow }: { warning?: string; sendNow: boolean }) {
  if (warning === undefined) {
    const now = sendNow ? ', Ctrl+Enter to send now' : '';
    const text = 'Enter to send, Shift+Enter for newline' + now;
    return <p className="composer-hint">{text}</p>;
  }
  return (
    <p id={HINT_ID} className="composer-hint composer-hint-warn" role="status">
      {warning}
    </p>
  );
}

/**
 * Counter (and reason when over) in place of the keyboard hint; not a live region.
 * @param props - the length note of the draft.
 * @returns the hint line.
 */
export function LimitHint({ note }: { note: LengthNote }) {
  const className =
    'composer-hint composer-hint-limit' + (note.level === 'over' ? ' composer-hint-over' : '');
  return (
    <p id={LIMIT_ID} className={className}>
      {note.sentence !== undefined && <span className="composer-hint-text">{note.sentence}</span>}
      <span className="composer-hint-counter" aria-hidden="true">
        {note.counter}
      </span>
    </p>
  );
}

/**
 * Counts Enter presses that were refused for length, so the live region can say why again.
 * @param over - whether the draft is over the limit.
 * @returns the count, and a wrapper that refuses instead of acting while over.
 */
export function useRefusals(over: boolean) {
  const [blocked, setBlocked] = useState(0);
  const refuse = (): void => setBlocked((n) => n + 1);
  return { blocked, whenOver: (go: () => void) => (): void => (over ? refuse() : go()) };
}

/**
 * Text of the hidden live region: set when the draft crosses into near or over (or back), never
 * per keystroke, and set again after a blocked Enter.
 * @param note - the draft's length note, if any.
 * @param blocked - count of sends refused for length.
 * @returns the text to announce.
 */
export function useLimitAnnouncement(note: LengthNote | undefined, blocked: number): string {
  const [text, setText] = useState('');
  const latest = useRef(note);
  const level = note?.level;
  useEffect(() => {
    latest.current = note;
  });
  useEffect(() => {
    setText(latest.current?.announcement ?? '');
  }, [level]);
  useEffect(() => {
    if (blocked === 0) return undefined;
    setText('');
    const timer = setTimeout(() => setText(latest.current?.announcement ?? ''), REANNOUNCE_MS);
    return () => clearTimeout(timer);
  }, [blocked]);
  return text;
}

interface AnnouncementsProps {
  limit: string;
  paste?: PasteNote;
  /** Files refused while a command opens another chat. */
  filesBlocked?: FilesBlockNote;
}

/**
 * What a screen reader hears: the length note and what became of a paste, the paste in its own span so
 * one changing does not repeat the other. A refused paste also shows, as an alert.
 * @param props - the length announcement and the note about the last paste.
 * @returns the live regions.
 */
export function Announcements({ limit, paste, filesBlocked }: AnnouncementsProps) {
  const refusal = paste?.refused ? paste : undefined;
  return (
    <>
      {filesBlocked && (
        <div key={filesBlocked.id} id={FILES_BLOCKED_ID} className="composer-notice" role="alert">
          <p>{filesBlocked.text}</p>
        </div>
      )}
      {refusal && (
        <div key={refusal.id} className="composer-notice" role="alert">
          <p>{refusal.text}</p>
        </div>
      )}
      <p className="visually-hidden" role="status" aria-atomic="false">
        {limit}
        {paste && !refusal && <span key={paste.id}> {paste.text}</span>}
      </p>
    </>
  );
}

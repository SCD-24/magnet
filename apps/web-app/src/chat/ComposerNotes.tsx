import { useEffect, useRef, useState } from 'react';
import { FILES_BLOCKED_ID, type FilesBlockNote } from './filesBlock';
import type { LengthNote } from './messageLimit';
import type { PasteNote } from './pasteText';

export const HINT_ID = 'composer-no-mention';
export const LIMIT_ID = 'composer-limit';
const REANNOUNCE_MS = 50;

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

export function useRefusals(over: boolean) {
  const [blocked, setBlocked] = useState(0);
  const refuse = (): void => setBlocked((n) => n + 1);
  return { blocked, whenOver: (go: () => void) => (): void => (over ? refuse() : go()) };
}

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
  filesBlocked?: FilesBlockNote;
}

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

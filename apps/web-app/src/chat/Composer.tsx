import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { AttachmentRef } from '../api';
import { LIMITS_TEXT } from './attachmentLimits';
import { AttachButton, AttachmentTray, LIMITS_ID } from './AttachmentTray';
import { autosize } from './autosize';
import { isOverLimit, lengthNote, type LengthNote } from './messageLimit';
import { useMentions, MentionList, hasMention, type MentionControl } from './mentions';
import { usePasteText, type PasteNote } from './pasteText';
import { useComposerTray, type AttachmentTarget, type Tray } from './useAttachments';

/** Text to place in the composer; a new nonce applies it again. */
export interface ComposerDraft {
  text: string;
  nonce: number;
}

/** Props of Composer. */
export interface ComposerProps {
  busy: boolean;
  /** `attachments` is set only when the message carries files; `text` may then be empty. */
  onSend: (text: string, attachments?: AttachmentRef[]) => void;
  /**
   * Stops what the agent is doing, then sends; resolves false when nothing was sent (the draft
   * stays). With it the composer offers Send now (Ctrl/Cmd+Enter) beside Send.
   */
  onSendNow?: (text: string, attachments?: AttachmentRef[]) => Promise<boolean>;
  /** Turns on attaching files (attach, drop, paste) when the shared-files client is there. */
  attachments?: AttachmentTarget;
  /** Fills the textarea and focuses it when its nonce changes; never sends. */
  draft?: ComposerDraft;
  /** Focuses the message box when this composer mounts (or the flag turns on). */
  focusOnMount?: boolean;
  /** Agent handle (e.g. "@dev") shown in the placeholder. */
  handle?: string;
  /** Handles (without @) that '@' autocompletes; omit for no autocomplete. */
  mentionHandles?: readonly string[];
  /** Shown while the draft is not empty and mentions nobody. */
  noMentionHint?: string;
  /** Disables the box and Send; `disabledReason` replaces the placeholder. */
  disabled?: boolean;
  disabledReason?: string;
}

function useDraft(
  draft: ComposerDraft | undefined,
  setValue: (text: string) => void,
  ref: React.RefObject<HTMLTextAreaElement | null>,
) {
  const text = draft?.text;
  const nonce = draft?.nonce;
  useEffect(() => {
    if (text === undefined) return;
    setValue(text);
    const area = ref.current;
    if (!area) return;
    area.focus();
    area.setSelectionRange(text.length, text.length);
    // Keyed on the nonce only: re-renders with the same nonce keep user edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);
}

const HINT_ID = 'composer-no-mention';
const LIMIT_ID = 'composer-limit';
/** Pause that makes a screen reader read the same live text again. */
const REANNOUNCE_MS = 50;

/** Tooltip and accessible description of Send now. */
export const SEND_NOW_HELP = 'Stops what the agent is doing and sends this now';

/** Enter sends (queues); with Send now offered, Ctrl/Cmd+Enter sends now. */
function enterSends(mentions: MentionControl, submit: () => void, submitNow?: () => void) {
  return (event: KeyboardEvent): void => {
    if (mentions.onKeyDown(event)) return;
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    const now = submitNow && (event.ctrlKey || event.metaKey);
    if (now) submitNow();
    else submit();
  };
}

interface SendArgs {
  value: string;
  busy: boolean;
  props: Pick<ComposerProps, 'onSend' | 'onSendNow'>;
  clear: () => void;
  mentions: MentionControl;
  tray: Tray;
}

/** Send now of this draft: clears it only once something was sent (a failed stop keeps it). */
function sendNowOf(
  onSendNow: ComposerProps['onSendNow'],
  text: string | null,
  refs: AttachmentRef[],
  done: () => void,
) {
  if (!onSendNow) return undefined;
  return (): void => {
    if (text === null) return;
    void onSendNow(text, refs.length > 0 ? refs : undefined).then((sent) => {
      if (sent) done();
    });
  };
}

/** Counts Enter presses that were refused for length, so the live region can say why again. */
function useRefusals(over: boolean) {
  const [blocked, setBlocked] = useState(0);
  const refuse = (): void => setBlocked((n) => n + 1);
  return { blocked, whenOver: (go: () => void) => (): void => (over ? refuse() : go()) };
}

function useSend({ value, busy, props, clear, mentions, tray }: SendArgs) {
  const { refs } = tray;
  const { onSend, onSendNow } = props;
  const over = isOverLimit(value);
  const { blocked, whenOver } = useRefusals(over);
  const canSend = (value.trim().length > 0 || refs.length > 0) && !busy && !tray.uploading && !over;
  const done = (): void => {
    clear();
    tray.clear();
  };
  const send = (): void => {
    if (refs.length > 0) onSend(value.trim(), refs);
    else onSend(value.trim());
    done();
  };
  // Enter on a draft that is too long changes nothing; the live region says why, again.
  const submit = canSend ? send : whenOver(() => undefined);
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submit();
  };
  const sendNow = sendNowOf(onSendNow, canSend ? value.trim() : null, refs, done);
  const now = sendNow && whenOver(sendNow);
  const onKeyDown = enterSends(mentions, submit, now);
  return { canSend, over, blocked, onSubmit, submitNow: now, onKeyDown };
}

function useComposer(props: ComposerProps) {
  const { busy, draft, focusOnMount, mentionHandles, attachments, disabled } = props;
  const [value, setValue] = useState('');
  const files = useComposerTray(attachments, disabled === true);
  const input = useRef<HTMLTextAreaElement>(null);
  const mentions = useMentions(mentionHandles, value, setValue, input);
  useDraft(draft, setValue, input);
  useLayoutEffect(() => {
    if (input.current) autosize(input.current);
  }, [value]);
  useEffect(() => {
    if (focusOnMount) input.current?.focus();
  }, [focusOnMount]);
  const paste = usePasteText(files);
  const clear = (): void => {
    setValue('');
    paste.reset();
  };
  const send = useSend({ value, busy, props, clear, mentions, tray: files.tray });
  return { value, setValue, input, mentions, files, paste, ...send };
}

interface InputProps {
  composer: ReturnType<typeof useComposer>;
  placeholder: string;
  disabled: boolean;
  describedBy?: string;
}

function MessageInput({ composer, placeholder, disabled, describedBy }: InputProps) {
  const { value, setValue, input, mentions, onKeyDown, paste, over } = composer;
  return (
    <textarea
      ref={input}
      rows={1}
      aria-label="Message"
      placeholder={placeholder}
      value={value}
      disabled={disabled}
      aria-describedby={describedBy}
      aria-invalid={over ? true : undefined}
      {...mentions.inputProps}
      onChange={(event) => {
        setValue(event.target.value);
        mentions.onCaret(event.target.value, event.target.selectionStart);
      }}
      onClick={(event) => mentions.onCaret(value, event.currentTarget.selectionStart)}
      onKeyDown={onKeyDown}
      onPaste={paste.onPaste}
    />
  );
}

function placeholderFor(handle: string | undefined, reason: string | undefined): string {
  if (reason) return reason;
  return handle ? `Message ${handle}…` : 'Message…';
}

function SendButton({ disabled }: { disabled: boolean }) {
  return (
    <button type="submit" className="button button-primary composer-send" disabled={disabled}>
      Send
    </button>
  );
}

function SendNowButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className="button composer-send-now"
      disabled={disabled}
      onClick={onClick}
      title={SEND_NOW_HELP}
      aria-keyshortcuts="Control+Enter Meta+Enter"
    >
      Send now
    </button>
  );
}

function Hint({ warning, sendNow }: { warning?: string; sendNow: boolean }) {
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

/** Counter (and reason when over) in place of the keyboard hint; not a live region. */
function LimitHint({ note }: { note: LengthNote }) {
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
 * Text of the hidden live region: set when the draft crosses into near or over (or back), never
 * per keystroke, and set again after a blocked Enter.
 */
function useLimitAnnouncement(note: LengthNote | undefined, blocked: number): string {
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

/**
 * What a screen reader hears: the length note and what became of a paste, the paste in its own span so
 * one changing does not repeat the other. A refused paste also shows, as an alert.
 */
function Announcements({ limit, paste }: { limit: string; paste?: PasteNote }) {
  const refusal = paste?.refused ? paste : undefined;
  return (
    <>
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

interface BoxProps {
  composer: ReturnType<typeof useComposer>;
  placeholder: string;
  disabled: boolean;
  describedBy?: string;
}

function ComposerBox({ composer, placeholder, disabled, describedBy }: BoxProps) {
  const { files } = composer;
  const dragClass = files.dragging ? ' composer-box-dragging' : '';
  const boxClass = 'composer-box' + dragClass + (composer.over ? ' composer-box-over' : '');
  return (
    <div className={boxClass} {...files.dropHandlers}>
      {files.enabled && <AttachmentTray tray={files.tray} messageBox={composer.input} />}
      <MessageInput {...{ composer, placeholder, disabled, describedBy }} />
      <MentionList control={composer.mentions} />
      {files.enabled && <AttachButton onFiles={files.tray.add} disabled={!files.tray.ready} />}
      {composer.submitNow && (
        <SendNowButton disabled={!composer.canSend || disabled} onClick={composer.submitNow} />
      )}
      <SendButton disabled={!composer.canSend || disabled} />
      {files.enabled && (
        <p id={LIMITS_ID} className="composer-limits">
          {LIMITS_TEXT}
        </p>
      )}
    </div>
  );
}

/**
 * Docked message form: Enter sends, Shift+Enter inserts a newline. With mention handles, typing
 * '@' offers them in a listbox (arrows move, Enter or Tab inserts, Escape closes). With an
 * attachment target, files can be attached, dropped or pasted; they upload first and go by
 * reference, and Send waits for them.
 * @param props - busy flag, send callback, optional draft, handle, mention, attachment and disabled
 * options.
 * @returns the composer form.
 */
export function Composer(props: ComposerProps) {
  const composer = useComposer(props);
  const { disabled = false, noMentionHint, handle, disabledReason } = props;
  const placeholder = placeholderFor(handle, disabled ? disabledReason : undefined);
  const limit = lengthNote(composer.value, composer.files.enabled);
  const text = composer.value.trim();
  const noMention = noMentionHint !== undefined && text !== '' && !hasMention(text);
  const warning = noMention ? noMentionHint : undefined;
  const announcement = useLimitAnnouncement(limit, composer.blocked);
  const describedBy = limit ? limit.sentence && LIMIT_ID : warning && HINT_ID;
  return (
    <form className={limit ? 'composer composer-limit' : 'composer'} onSubmit={composer.onSubmit}>
      <ComposerBox {...{ composer, placeholder, disabled, describedBy }} />
      {limit ? (
        <LimitHint note={limit} />
      ) : (
        <Hint warning={warning} sendNow={composer.submitNow !== undefined} />
      )}
      <Announcements limit={announcement} paste={composer.paste.note} />
    </form>
  );
}

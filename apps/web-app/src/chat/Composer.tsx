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
import { useMentions, MentionList, hasMention, type MentionControl } from './mentions';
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

function useSend({ value, busy, props, clear, mentions, tray }: SendArgs) {
  const { refs } = tray;
  const { onSend, onSendNow } = props;
  const canSend = (value.trim().length > 0 || refs.length > 0) && !busy && !tray.uploading;
  const done = (): void => {
    clear();
    tray.clear();
  };
  const submit = (): void => {
    if (!canSend) return;
    if (refs.length > 0) onSend(value.trim(), refs);
    else onSend(value.trim());
    done();
  };
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submit();
  };
  const now = sendNowOf(onSendNow, canSend ? value.trim() : null, refs, done);
  return { canSend, onSubmit, submitNow: now, onKeyDown: enterSends(mentions, submit, now) };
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
  const clear = (): void => setValue('');
  const send = useSend({ value, busy, props, clear, mentions, tray: files.tray });
  return { value, setValue, input, mentions, files, ...send };
}

interface InputProps {
  composer: ReturnType<typeof useComposer>;
  placeholder: string;
  disabled: boolean;
  describedBy?: string;
}

function MessageInput({ composer, placeholder, disabled, describedBy }: InputProps) {
  const { value, setValue, input, mentions, onKeyDown, files } = composer;
  return (
    <textarea
      ref={input}
      rows={1}
      aria-label="Message"
      placeholder={placeholder}
      value={value}
      disabled={disabled}
      aria-describedby={describedBy}
      {...mentions.inputProps}
      onChange={(event) => {
        setValue(event.target.value);
        mentions.onCaret(event.target.value, event.target.selectionStart);
      }}
      onClick={(event) => mentions.onCaret(value, event.currentTarget.selectionStart)}
      onKeyDown={onKeyDown}
      onPaste={files.onPaste}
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
    return <p className="composer-hint">{`Enter to send, Shift+Enter for newline${now}`}</p>;
  }
  return (
    <p id="composer-no-mention" className="composer-hint composer-hint-warn" role="status">
      {warning}
    </p>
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
  const boxClass = files.dragging ? 'composer-box composer-box-dragging' : 'composer-box';
  return (
    <div className={boxClass} {...files.dropHandlers}>
      {files.enabled && <AttachmentTray tray={files.tray} />}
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
  const text = composer.value.trim();
  const warn = noMentionHint !== undefined && text !== '' && !hasMention(text);
  return (
    <form className="composer" onSubmit={composer.onSubmit}>
      <ComposerBox
        composer={composer}
        placeholder={placeholder}
        disabled={disabled}
        describedBy={warn ? 'composer-no-mention' : undefined}
      />
      <Hint warning={warn ? noMentionHint : undefined} sendNow={composer.submitNow !== undefined} />
    </form>
  );
}

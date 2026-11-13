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

function enterSends(mentions: MentionControl, submit: () => void) {
  return (event: KeyboardEvent): void => {
    if (mentions.onKeyDown(event)) return;
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };
}

function useSend(
  value: string,
  busy: boolean,
  onSend: ComposerProps['onSend'],
  clear: () => void,
  mentions: MentionControl,
  tray: Tray,
) {
  const { refs } = tray;
  const canSend = (value.trim().length > 0 || refs.length > 0) && !busy && !tray.uploading;
  const submit = (): void => {
    if (!canSend) return;
    if (refs.length > 0) onSend(value.trim(), refs);
    else onSend(value.trim());
    clear();
    tray.clear();
  };
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submit();
  };
  return { canSend, onSubmit, onKeyDown: enterSends(mentions, submit) };
}

function useComposer(props: ComposerProps) {
  const { busy, onSend, draft, focusOnMount, mentionHandles, attachments, disabled } = props;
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
  const send = useSend(value, busy, onSend, () => setValue(''), mentions, files.tray);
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

function Hint({ warning }: { warning?: string }) {
  if (warning === undefined) {
    return <p className="composer-hint">Enter to send, Shift+Enter for newline</p>;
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
      <Hint warning={warn ? noMentionHint : undefined} />
    </form>
  );
}

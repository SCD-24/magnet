import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { autosize } from './autosize';
import { useMentions, MentionList, hasMention, type MentionControl } from './mentions';

/** Text to place in the composer; a new nonce applies it again. */
export interface ComposerDraft {
  text: string;
  nonce: number;
}

/** Props of Composer. */
export interface ComposerProps {
  busy: boolean;
  onSend: (text: string) => void;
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
  ref: React.RefObject<HTMLTextAreaElement>,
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

function useSend(
  value: string,
  busy: boolean,
  onSend: (text: string) => void,
  clear: () => void,
  mentions: MentionControl,
) {
  const canSend = value.trim().length > 0 && !busy;
  const submit = (): void => {
    if (!canSend) return;
    onSend(value.trim());
    clear();
  };
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submit();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (mentions.onKeyDown(event)) return;
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };
  return { canSend, onSubmit, onKeyDown };
}

function useComposer({ busy, onSend, draft, focusOnMount, mentionHandles }: ComposerProps) {
  const [value, setValue] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const mentions = useMentions(mentionHandles, value, setValue, input);
  useDraft(draft, setValue, input);
  useLayoutEffect(() => {
    if (input.current) autosize(input.current);
  }, [value]);
  useEffect(() => {
    if (focusOnMount) input.current?.focus();
  }, [focusOnMount]);
  const send = useSend(value, busy, onSend, () => setValue(''), mentions);
  return { value, setValue, input, mentions, ...send };
}

interface InputProps {
  composer: ReturnType<typeof useComposer>;
  placeholder: string;
  disabled: boolean;
  describedBy?: string;
}

function MessageInput({ composer, placeholder, disabled, describedBy }: InputProps) {
  const { value, setValue, input, mentions, onKeyDown } = composer;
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

/**
 * Docked message form: Enter sends, Shift+Enter inserts a newline. With mention handles, typing
 * '@' offers them in a listbox (arrows move, Enter or Tab inserts, Escape closes).
 * @param props - busy flag, send callback, optional draft, handle, mention and disabled options.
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
      <div className="composer-box">
        <MessageInput
          composer={composer}
          placeholder={placeholder}
          disabled={disabled}
          describedBy={warn ? 'composer-no-mention' : undefined}
        />
        <MentionList control={composer.mentions} />
        <SendButton disabled={!composer.canSend || disabled} />
      </div>
      <Hint warning={warn ? noMentionHint : undefined} />
    </form>
  );
}

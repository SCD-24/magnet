import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { autosize } from './autosize';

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

function useSend(value: string, busy: boolean, onSend: (text: string) => void, clear: () => void) {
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
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };
  return { canSend, onSubmit, onKeyDown };
}

function useComposer({ busy, onSend, draft, focusOnMount }: ComposerProps) {
  const [value, setValue] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  useDraft(draft, setValue, input);
  useLayoutEffect(() => {
    if (input.current) autosize(input.current);
  }, [value]);
  useEffect(() => {
    if (focusOnMount) input.current?.focus();
  }, [focusOnMount]);
  const send = useSend(value, busy, onSend, () => setValue(''));
  return { value, setValue, input, ...send };
}

/**
 * Docked message form: Enter sends, Shift+Enter inserts a newline.
 * @param props - busy flag, send callback, optional draft, handle and focus-on-mount flag.
 * @returns the composer form.
 */
export function Composer(props: ComposerProps) {
  const { value, setValue, canSend, onSubmit, onKeyDown, input } = useComposer(props);
  const placeholder = props.handle ? `Message ${props.handle}…` : 'Message…';
  return (
    <form className="composer" onSubmit={onSubmit}>
      <div className="composer-box">
        <textarea
          ref={input}
          rows={1}
          aria-label="Message"
          placeholder={placeholder}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="button button-primary composer-send" disabled={!canSend}>
          Send
        </button>
      </div>
      <p className="composer-hint">Enter to send, Shift+Enter for newline</p>
    </form>
  );
}

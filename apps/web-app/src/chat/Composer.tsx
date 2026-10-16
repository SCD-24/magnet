import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

/** Props of Composer. */
export interface ComposerProps {
  busy: boolean;
  onSend: (text: string) => void;
  /** Focuses the message box when this composer mounts (or the flag turns on). */
  focusOnMount?: boolean;
}

function useComposer({ busy, onSend, focusOnMount }: ComposerProps) {
  const [value, setValue] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusOnMount) input.current?.focus();
  }, [focusOnMount]);
  const canSend = value.trim().length > 0 && !busy;
  const submit = (): void => {
    if (!canSend) return;
    onSend(value.trim());
    setValue('');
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
  return { value, setValue, canSend, onSubmit, onKeyDown, input };
}

/**
 * Message form: Enter sends, Shift+Enter inserts a newline.
 * @param props - busy flag, send callback and optional focus-on-mount flag.
 * @returns the composer form.
 */
export function Composer(props: ComposerProps) {
  const { value, setValue, canSend, onSubmit, onKeyDown, input } = useComposer(props);
  return (
    <form className="composer" onSubmit={onSubmit}>
      <label className="composer-field">
        Message
        <textarea
          ref={input}
          rows={2}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={onKeyDown}
        />
      </label>
      <button type="submit" className="button button-primary" disabled={!canSend}>
        Send
      </button>
    </form>
  );
}

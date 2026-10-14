import { useState, type FormEvent, type KeyboardEvent } from 'react';

/** Props of Composer. */
export interface ComposerProps {
  busy: boolean;
  onSend: (text: string) => void;
}

function useComposer({ busy, onSend }: ComposerProps) {
  const [value, setValue] = useState('');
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
  return { value, setValue, canSend, onSubmit, onKeyDown };
}

/**
 * Message form: Enter sends, Shift+Enter inserts a newline.
 * @param props - busy flag and send callback.
 * @returns the composer form.
 */
export function Composer(props: ComposerProps) {
  const { value, setValue, canSend, onSubmit, onKeyDown } = useComposer(props);
  return (
    <form className="composer" onSubmit={onSubmit}>
      <label className="composer-field">
        Message
        <textarea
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

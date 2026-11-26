import { useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import type { NameCheck } from './railSections';

const INPUT_ID = 'section-name';
const ERROR_ID = 'section-name-error';

/** Props of SectionNameDialog. */
export interface SectionNameDialogProps {
  /** The section being renamed; without it the dialog creates a section. */
  section?: { id: string; name: string };
  /** Checks a typed name against the current sections (`ignoreId` is the section being renamed). */
  check: (name: string, ignoreId?: string) => NameCheck;
  /** Called with the checked, trimmed name. */
  onSubmit: (name: string) => void;
  onClose: () => void;
}

function useNameForm(props: SectionNameDialogProps) {
  const { section, check, onSubmit, onClose } = props;
  const [typed, setTyped] = useState(section?.name ?? '');
  const [error, setError] = useState('');
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const result = check(typed, section?.id);
    if (!result.ok) {
      setError(result.error);
    } else if (result.name === section?.name) {
      onClose();
    } else {
      onSubmit(result.name);
    }
  };
  const change = (value: string): void => {
    setTyped(value);
    setError('');
  };
  return { typed, error, submit, change };
}

function NameField({ form }: { form: ReturnType<typeof useNameForm> }) {
  return (
    <>
      <div className="field">
        <label htmlFor={INPUT_ID}>Section name</label>
        <input
          id={INPUT_ID}
          type="text"
          value={form.typed}
          autoComplete="off"
          aria-invalid={form.error !== ''}
          aria-describedby={ERROR_ID}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => form.change(event.target.value)}
        />
      </div>
      <p id={ERROR_ID} role="alert" className="field-error">
        {form.error}
      </p>
    </>
  );
}

/**
 * Modal with one field that names a new sidebar section or renames one. A name that is empty, too
 * long, taken or over the limit is an inline error; an unchanged name just closes.
 * @param props - the section (when renaming), the name check and the callbacks.
 * @returns the modal.
 */
export function SectionNameDialog(props: SectionNameDialogProps) {
  const renaming = props.section !== undefined;
  const form = useNameForm(props);
  return (
    <SettingsModal
      title={renaming ? 'Rename section' : 'New section'}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${INPUT_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={form.submit} noValidate>
        <NameField form={form} />
        <div className="new-agent-actions">
          <button type="button" className="button" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="button button-primary">
            {renaming ? 'Save' : 'Create section'}
          </button>
        </div>
      </form>
    </SettingsModal>
  );
}

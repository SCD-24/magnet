import { useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { MAX_SECTIONS } from './railSections';

const NONE = '';
const NEW = '__new__';

export interface MoveToSectionDialogProps {
  agent: string;
  sections: readonly { id: string; name: string }[];
  current: string | null;
  canCreate: boolean;
  onMove: (sectionId: string | null) => void;
  onNewSection: () => void;
  onClose: () => void;
}

interface PickProps {
  value: string;
  label: string;
  note?: string;
  checked: boolean;
  disabled?: boolean;
  onPick: (value: string) => void;
}

function Pick({ value, label, note, checked, disabled, onPick }: PickProps) {
  return (
    <label className="section-pick-row" data-selected={checked ? '' : undefined}>
      <input
        type="radio"
        name="section-pick"
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={() => onPick(value)}
      />
      <span className="section-pick-name" title={label}>
        {label}
      </span>
      {note && <span className="section-pick-note"> {note}</span>}
    </label>
  );
}

function useChoice(props: MoveToSectionDialogProps) {
  const { current, onMove, onNewSection, onClose } = props;
  const start = current ?? NONE;
  const [value, setValue] = useState(start);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (value === NEW) onNewSection();
    else if (value === start) onClose();
    else onMove(value === NONE ? null : value);
  };
  return { value, setValue, start, submit };
}

type ChoicesProps = MoveToSectionDialogProps & ReturnType<typeof useChoice>;

function NewPick({ canCreate, value, setValue }: ChoicesProps) {
  return (
    <Pick
      onPick={setValue}
      value={NEW}
      label="New section…"
      note={canCreate ? undefined : `(you have ${String(MAX_SECTIONS)} already)`}
      checked={value === NEW}
      disabled={!canCreate}
    />
  );
}

function Choices(props: ChoicesProps) {
  const { value, setValue, start } = props;
  const row = (id: string, label: string) => (
    <Pick
      key={id}
      onPick={setValue}
      value={id}
      label={label}
      note={id === start ? '(current)' : undefined}
      checked={value === id}
    />
  );
  return (
    <fieldset className="section-pick">
      <legend>Section for {props.agent}</legend>
      {row(NONE, 'No section')}
      {props.sections.map((s) => row(s.id, s.name))}
      <NewPick {...props} />
    </fieldset>
  );
}

export function MoveToSectionDialog(props: MoveToSectionDialogProps) {
  const choice = useChoice(props);
  return (
    <SettingsModal
      title="Move to section"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus='input[type="radio"]:checked'
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={choice.submit}>
        <Choices {...props} {...choice} />
        <div className="new-agent-actions">
          <button type="button" className="button" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="button button-primary">
            Move
          </button>
        </div>
      </form>
    </SettingsModal>
  );
}

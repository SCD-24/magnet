import { useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { MAX_SECTIONS } from './railSections';

/** Value of the radio that stands for no section (the agent returns to TEAMMATES). */
const NONE = '';
/** Value of the radio that asks for a new section; section ids are never this. */
const NEW = '__new__';

/** Props of MoveToSectionDialog. */
export interface MoveToSectionDialogProps {
  /** The agent being moved, as shown in the rail (`@alice`). */
  agent: string;
  sections: readonly { id: string; name: string }[];
  /** Id of the section the agent is in now; null for none. */
  current: string | null;
  /** False when the limit of sections is reached; the New section… radio is then disabled. */
  canCreate: boolean;
  /** Called with the chosen section id, or null for no section. */
  onMove: (sectionId: string | null) => void;
  /** Called when the user chose New section…; the caller opens the create dialog. */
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

/** The "New section…" radio; disabled with a reason at the limit. */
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

/** The radio list: No section, each section, New section…. */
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

/**
 * Modal that moves one agent to a section, to none, or to a new section. The radio list starts on
 * where the agent is now; Move on that choice just closes.
 * @param props - the agent, the sections, where the agent is and the callbacks.
 * @returns the modal.
 */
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

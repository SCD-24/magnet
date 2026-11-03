import {
  MAX_CUSTOM_SKILLS,
  SKILL_DESCRIPTION_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_NAME_MAX,
  skillKeyFromName,
} from '@magnet/api-contract/skills';
import { useRef, useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError } from '../api';
import type { SkillItem, SkillTexts } from './skillsApi';

const NAME_ID = 'skill-name';
const SAVE_FAILED = 'Could not save the skill. Try again.';
const LIMIT_TEXT = `You can keep up to ${String(MAX_CUSTOM_SKILLS)} of your own skills. Delete one to add another.`;
const INSTRUCTIONS_ROWS = 10;

/** Props of SkillEditor. */
export interface SkillEditorProps {
  /** The skill to edit; undefined adds a new one. */
  skill?: SkillItem;
  /** Saves the texts; the editor closes through `onSaved` once it resolves. */
  save: (texts: SkillTexts) => Promise<void>;
  onUnauthorized: () => void;
  onClose: () => void;
  onSaved: (texts: SkillTexts) => void;
}

/** The message for a refused save: a taken name, the limit, or a generic failure. */
function failureText(error: unknown, name: string): string {
  const reason = error instanceof ApiError ? error.reason : '';
  if (reason === 'skill_name_taken')
    return `You already have a skill named ${name}. Pick another name.`;
  return reason === 'skill_limit' ? LIMIT_TEXT : SAVE_FAILED;
}

/** Save state of the editor and the submit handler that saves the texts once. */
function useSave(props: SkillEditorProps, texts: SkillTexts, valid: boolean) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Set synchronously so a second submit in the same tick never saves twice.
  const sending = useRef(false);
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (!valid || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    props.save(texts).then(
      () => props.onSaved(texts),
      (e: unknown) => {
        sending.current = false;
        setBusy(false);
        if (e instanceof ApiError && e.code === 'unauthorized') props.onUnauthorized();
        else setError(failureText(e, texts.name));
      },
    );
  };
  return { busy, error, onSubmit };
}

/** Whether every field is filled and the name has a letter or digit to make its key from. */
function isValid(texts: SkillTexts): boolean {
  const filled = [texts.name, texts.description, texts.instructions].every((v) => v.trim() !== '');
  return filled && skillKeyFromName(texts.name) !== undefined;
}

/** The texts being edited, starting from the skill's, with the save state. */
function useEditor(props: SkillEditorProps) {
  const [texts, setTexts] = useState<SkillTexts>({
    name: props.skill?.name ?? '',
    description: props.skill?.description ?? '',
    instructions: props.skill?.instructions ?? '',
  });
  const valid = isValid(texts);
  const set = (field: keyof SkillTexts) => (value: string) =>
    setTexts((current) => ({ ...current, [field]: value }));
  return { texts, set, valid, ...useSave(props, texts, valid) };
}

interface FieldProps {
  id: string;
  label: string;
  value: string;
  max: number;
  /** Shown before the length limit in the help text. */
  help: string;
  multiline?: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}

/** A labelled, required text field whose help text states its length limit. */
function TextField({ id, label, value, max, help, multiline, disabled, onChange }: FieldProps) {
  const helpId = `${id}-help`;
  const common = {
    id,
    value,
    maxLength: max,
    disabled,
    required: true,
    'aria-describedby': helpId,
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {multiline ? (
        <textarea {...common} className="system-textarea" rows={INSTRUCTIONS_ROWS} />
      ) : (
        <input {...common} type="text" autoComplete="off" />
      )}
      <p id={helpId} className="settings-help">
        {`${help} ${String(value.length)} of ${String(max)} characters.`}
      </p>
    </div>
  );
}

type Editor = ReturnType<typeof useEditor>;

/** The editor's fields in order, with their limits. */
const FIELDS: readonly (Omit<FieldProps, 'value' | 'disabled' | 'onChange'> & {
  field: keyof SkillTexts;
})[] = [
  {
    field: 'name',
    id: NAME_ID,
    label: 'Name',
    max: SKILL_NAME_MAX,
    help: 'Required; must contain a letter or digit.',
  },
  {
    field: 'description',
    id: 'skill-description',
    label: 'Description',
    max: SKILL_DESCRIPTION_MAX,
    help: 'Required. One line telling the agent when the skill applies.',
  },
  {
    field: 'instructions',
    id: 'skill-instructions',
    label: 'Instructions',
    max: SKILL_INSTRUCTIONS_MAX,
    help: 'Required.',
    multiline: true,
  },
];

function Fields({ editor }: { editor: Editor }) {
  return (
    <>
      {FIELDS.map(({ field, ...config }) => (
        <TextField
          key={field}
          {...config}
          value={editor.texts[field]}
          disabled={editor.busy}
          onChange={editor.set(field)}
        />
      ))}
    </>
  );
}

function EditorActions({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" onClick={onClose}>
        Cancel
      </button>
      <button
        type="submit"
        className="button button-primary"
        disabled={!editor.valid || editor.busy}
      >
        {editor.busy ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}

/**
 * Modal that edits a skill's name, description and instructions, or adds a new skill.
 * @param props - the skill (if editing), the save call and the close/saved callbacks.
 * @returns the modal.
 */
export function SkillEditor(props: SkillEditorProps) {
  const editor = useEditor(props);
  return (
    <SettingsModal
      title={props.skill ? `Edit ${props.skill.name}` : 'Add skill'}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${NAME_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={editor.onSubmit} aria-busy={editor.busy}>
        <Fields editor={editor} />
        <p role="alert" className="field-error">
          {editor.error}
        </p>
        <EditorActions editor={editor} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}

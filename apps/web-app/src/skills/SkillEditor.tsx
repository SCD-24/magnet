import {
  MAX_CUSTOM_SKILLS,
  SKILL_DESCRIPTION_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_NAME_MAX,
  skillKeyFromName,
} from '@magnet/api-contract/skills';
import { useRef, useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError, isUnauthorized } from '../api';
import type { SkillItem, SkillTexts } from './skillsApi';

const NAME_ID = 'skill-name';
const SAVE_FAILED = 'Could not save the skill. Try again.';
const LIMIT_TEXT = `You can keep up to ${String(MAX_CUSTOM_SKILLS)} of your own skills. Delete one to add another.`;
const INSTRUCTIONS_ROWS = 10;

export interface SkillEditorProps {
  skill?: SkillItem;
  save: (texts: SkillTexts) => Promise<void>;
  onUnauthorized: () => void;
  onClose: () => void;
  onSaved: (texts: SkillTexts) => void;
}

function failureText(error: unknown, name: string): string {
  const reason = error instanceof ApiError ? error.reason : '';
  if (reason === 'skill_name_taken')
    return `You already have a skill named ${name}. Pick another name.`;
  return reason === 'skill_limit' ? LIMIT_TEXT : SAVE_FAILED;
}

function useSave(props: SkillEditorProps, texts: SkillTexts, valid: boolean) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
        if (isUnauthorized(e)) props.onUnauthorized();
        else setError(failureText(e, texts.name));
      },
    );
  };
  return { busy, error, onSubmit };
}

function isValid(texts: SkillTexts): boolean {
  const filled = [texts.name, texts.description, texts.instructions].every((v) => v.trim() !== '');
  return filled && skillKeyFromName(texts.name) !== undefined;
}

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
  help: string;
  multiline?: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}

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

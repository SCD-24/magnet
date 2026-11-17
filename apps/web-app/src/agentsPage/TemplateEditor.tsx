import {
  AGENT_TEMPLATE_DESCRIPTION_MAX,
  AGENT_TEMPLATE_INSTRUCTIONS_MAX,
  AGENT_TEMPLATE_TITLE_MAX,
  MAX_CUSTOM_TEMPLATES,
} from '@magnet/api-contract/agent-templates';
import { GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError, isUnauthorized } from '../api';
import type { SetupItem } from '../agents/setupsApi';
import type { AgentTemplateItem, AgentTemplateSave, AgentTemplateTexts } from './agentTemplatesApi';

const TITLE_ID = 'template-title';
const SAVE_FAILED = 'Could not save the definition. Try again.';
const LIMIT_TEXT = `You can keep up to ${String(MAX_CUSTOM_TEMPLATES)} of your own definitions. Delete one to add another.`;
const INSTRUCTIONS_ROWS = 10;
const SETUP_ID = 'template-setup';

/** Props of TemplateEditor. */
export interface TemplateEditorProps {
  /** The definition to edit; undefined adds a new one. */
  template?: AgentTemplateItem;
  /** Saves the texts and setup key; the editor closes through `onSaved` once it resolves. */
  save: (texts: AgentTemplateSave) => Promise<void>;
  /** The setups a definition may start with; a failed list leaves only General. */
  listSetups: () => Promise<SetupItem[]>;
  onUnauthorized: () => void;
  onClose: () => void;
  onSaved: (texts: AgentTemplateTexts) => void;
}

function failureText(error: unknown): string {
  return error instanceof ApiError && error.reason === 'template_limit' ? LIMIT_TEXT : SAVE_FAILED;
}

/** Save state of the editor and the submit handler that saves the texts once. */
function useSave(props: TemplateEditorProps, texts: AgentTemplateSave, valid: boolean) {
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
        if (isUnauthorized(e)) props.onUnauthorized();
        else setError(failureText(e));
      },
    );
  };
  return { busy, error, onSubmit };
}

/** The listed setups once loaded; none while loading or after a failed or throwing load. */
function useSetups(listSetups: () => Promise<SetupItem[]>): SetupItem[] {
  const [setups, setSetups] = useState<SetupItem[]>([]);
  const load = useRef(listSetups);
  useEffect(() => {
    let live = true;
    new Promise<SetupItem[]>((resolve) => resolve(load.current())).then(
      (list) => live && setSetups(list),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return setups;
}

/** The texts being edited, starting from the definition's, with the setup key and save state. */
function useEditor(props: TemplateEditorProps) {
  const [texts, setTexts] = useState<AgentTemplateTexts>({
    title: props.template?.title ?? '',
    description: props.template?.description ?? '',
    instructions: props.template?.instructions ?? '',
  });
  // Untouched, the stored key is saved again even when it is not listed.
  const [setupKey, setSetupKey] = useState(props.template?.setupKey);
  const valid = texts.title.trim() !== '' && texts.instructions.trim() !== '';
  const set = (field: keyof AgentTemplateTexts) => (value: string) =>
    setTexts((current) => ({ ...current, [field]: value }));
  const body = setupKey === undefined ? texts : { ...texts, setupKey };
  return { texts, set, setupKey, setSetupKey, valid, ...useSave(props, body, valid) };
}

interface FieldProps {
  id: string;
  label: string;
  value: string;
  max: number;
  /** Shown before the length limit in the help text. */
  help?: string;
  multiline?: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}

/** A labelled text field whose help text states its length limit. */
function TextField({ id, label, value, max, help, multiline, disabled, onChange }: FieldProps) {
  const helpId = `${id}-help`;
  const common = {
    id,
    value,
    maxLength: max,
    disabled,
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
        {`${help ? `${help} ` : ''}${String(value.length)} of ${String(max)} characters.`}
      </p>
    </div>
  );
}

type Editor = ReturnType<typeof useEditor>;

/** The editor's fields in order, with their limits. */
const FIELDS: readonly (Omit<FieldProps, 'value' | 'disabled' | 'onChange'> & {
  field: keyof AgentTemplateTexts;
})[] = [
  {
    field: 'title',
    id: TITLE_ID,
    label: 'Title',
    max: AGENT_TEMPLATE_TITLE_MAX,
    help: 'Required.',
  },
  {
    field: 'description',
    id: 'template-description',
    label: 'Description (optional)',
    max: AGENT_TEMPLATE_DESCRIPTION_MAX,
  },
  {
    field: 'instructions',
    id: 'template-instructions',
    label: 'Instructions',
    max: AGENT_TEMPLATE_INSTRUCTIONS_MAX,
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

interface SetupFieldProps {
  editor: Editor;
  listSetups: () => Promise<SetupItem[]>;
}

/** The setup new agents from this definition start with; an unlisted key shows General. */
function SetupField({ editor, listSetups }: SetupFieldProps) {
  const setups = useSetups(listSetups).filter((setup) => setup.key !== GENERAL_SETUP_KEY);
  const listed = setups.some((setup) => setup.key === editor.setupKey);
  return (
    <div className="field">
      <label htmlFor={SETUP_ID}>Setup</label>
      <select
        id={SETUP_ID}
        value={listed ? editor.setupKey : GENERAL_SETUP_KEY}
        disabled={editor.busy}
        onChange={(event) => editor.setSetupKey(event.target.value)}
      >
        <option value={GENERAL_SETUP_KEY}>General</option>
        {setups.map((setup) => (
          <option key={setup.key} value={setup.key}>
            {setup.title}
          </option>
        ))}
      </select>
    </div>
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
 * Modal that edits an agent definition's title, description and instructions, or adds a new one.
 * @param props - the definition (if editing), the save call and the close/saved callbacks.
 * @returns the modal.
 */
export function TemplateEditor(props: TemplateEditorProps) {
  const editor = useEditor(props);
  return (
    <SettingsModal
      title={props.template ? `Edit ${props.template.title}` : 'Add definition'}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${TITLE_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={editor.onSubmit} aria-busy={editor.busy}>
        <Fields editor={editor} />
        <SetupField editor={editor} listSetups={props.listSetups} />
        <p role="alert" className="field-error">
          {editor.error}
        </p>
        <EditorActions editor={editor} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}

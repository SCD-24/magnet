import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Agent, Api } from '../api';
import { ClampedText } from './ClampedText';
import { ProfileEditForm } from './ProfileEditForm';
import { useProfileEditor, type ProfileEditor } from './useProfileEditor';

export interface ProfileSectionProps {
  api: Pick<Api, 'updateAgentProfile'>;
  agent: Agent;
  onSaved: (agent: Agent) => void;
  onUnauthorized: () => void;
}

const ARCHIVED_TEXT = "Archived agents can't be edited.";
const UNSAVED_TEXT = 'You have unsaved profile edits.';
const SAVED_TEXT = 'Profile saved';
const SAVED_VISIBLE_MS = 4000;

interface ReadValueProps {
  label: string;
  value?: string;
  empty: string;
  tone?: string;
  clamp?: boolean;
}

function ReadValue({ label, value, empty, tone = 'profile-value', clamp }: ReadValueProps) {
  const text = value?.trim() ?? '';
  return (
    <div className="profile-field">
      <dt>{label}</dt>
      <dd className={text === '' ? 'profile-empty' : tone}>
        {text !== '' && clamp ? <ClampedText text={text} /> : text === '' ? empty : text}
      </dd>
    </div>
  );
}

function ReadFields({ editor }: { editor: ProfileEditor }) {
  const { agent } = editor;
  return (
    <dl className="profile-read">
      <ReadValue label="Title" value={agent.title} empty="No title" />
      <ReadValue
        label="Description"
        value={agent.description}
        empty="No description"
        tone="profile-description"
      />
      {editor.withInstructions && (
        <ReadValue label="Instructions" value={agent.instructions} empty="No instructions" clamp />
      )}
    </dl>
  );
}

function ReadMode({ editor, archived }: { editor: ProfileEditor; archived: boolean }) {
  return (
    <>
      <ReadFields editor={editor} />
      {archived && <p className="settings-help">{ARCHIVED_TEXT}</p>}
    </>
  );
}

function useEditFocus(
  editing: boolean,
  titleInput: RefObject<HTMLInputElement | null>,
  editButton: RefObject<HTMLButtonElement | null>,
): void {
  const was = useRef(editing);
  useEffect(() => {
    if (editing === was.current) return;
    was.current = editing;
    (editing ? titleInput : editButton).current?.focus();
  }, [editing, titleInput, editButton]);
}

function EditButton(props: {
  editor: ProfileEditor;
  editButton: RefObject<HTMLButtonElement | null>;
}) {
  const { editor, editButton } = props;
  return (
    <button ref={editButton} type="button" className="button button-sm" onClick={editor.start}>
      {editor.hasUnsaved ? 'Continue editing' : 'Edit profile'}
    </button>
  );
}

function useSavedText(justSaved: boolean): string {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(justSaved);
    if (!justSaved) return undefined;
    const timer = window.setTimeout(() => setVisible(false), SAVED_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [justSaved]);
  return justSaved && visible ? SAVED_TEXT : '';
}

function useStatusText(editor: ProfileEditor): string {
  const saved = useSavedText(editor.justSaved);
  return saved || (editor.hasUnsaved ? UNSAVED_TEXT : '');
}

function SavedStatus({ text }: { text: string }) {
  return (
    <p role="status" className="settings-status profile-status">
      {text}
    </p>
  );
}

export function ProfileSection({ api, agent, onSaved, onUnauthorized }: ProfileSectionProps) {
  const editor = useProfileEditor({ agent, api, onSaved, onUnauthorized });
  const titleInput = useRef<HTMLInputElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  useEditFocus(editor.editing, titleInput, editButton);
  const status = useStatusText(editor);
  const archived = editor.agent.status === 'archived';
  const showEdit = editor.editing && !archived;
  return (
    <section className="settings-section profile-section" aria-labelledby="profile-heading">
      <div className="profile-head">
        <h3 id="profile-heading" tabIndex={-1} data-panel-section="profile">
          Profile
        </h3>
        {!showEdit && !archived && <EditButton editor={editor} editButton={editButton} />}
      </div>
      <SavedStatus text={status} />
      {showEdit ? (
        <ProfileEditForm editor={editor} titleInput={titleInput} />
      ) : (
        <ReadMode editor={editor} archived={archived} />
      )}
    </section>
  );
}

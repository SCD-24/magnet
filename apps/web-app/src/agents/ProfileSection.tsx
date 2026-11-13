import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Agent, Api } from '../api';
import { ClampedText } from './ClampedText';
import { ProfileEditForm } from './ProfileEditForm';
import { useProfileEditor, type ProfileEditor } from './useProfileEditor';

/** Props of ProfileSection. */
export interface ProfileSectionProps {
  api: Pick<Api, 'updateAgentProfile'>;
  agent: Agent;
  /** Receives the agent the server returned after a save or a version conflict. */
  onSaved: (agent: Agent) => void;
  onUnauthorized: () => void;
}

const ARCHIVED_TEXT = "Archived agents can't be edited.";
const UNSAVED_TEXT = 'You have unsaved profile edits.';
const SAVED_TEXT = 'Profile saved';
/** How long Profile saved stays in the live region. */
const SAVED_VISIBLE_MS = 4000;

interface ReadValueProps {
  label: string;
  value?: string;
  empty: string;
  /** Extra class of a filled value. */
  tone?: string;
  /** Shows the value clamped to four lines with Show all. */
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

/** Moves focus into the title when editing starts and back to Edit profile when it ends. */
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

/**
 * The text of the Profile saved live region: set on save, cleared after a while and on the next
 * edit (the editor drops justSaved then).
 */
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

/** Profile saved after a save, else the unsaved-edits line while a draft waits in read mode. */
function useStatusText(editor: ProfileEditor): string {
  const saved = useSavedText(editor.justSaved);
  return saved || (editor.hasUnsaved ? UNSAVED_TEXT : '');
}

/** Mounted for the whole section lifetime, empty until a save or until the draft is left unsaved:
 * screen readers skip a live region that appears already holding its text. */
function SavedStatus({ text }: { text: string }) {
  return (
    <p role="status" className="settings-status profile-status">
      {text}
    </p>
  );
}

/**
 * Profile of one agent: title, description and instructions, read-only until Edit profile is
 * pressed. Saving sends only the changed fields with the agent's version; a conflict keeps the
 * draft on top of the newer copy. Archived agents are read-only.
 * @param props - backend, the agent and the callbacks.
 * @returns the section.
 */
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

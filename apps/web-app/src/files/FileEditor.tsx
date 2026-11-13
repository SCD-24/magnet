import { useEffect, useId, useRef, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import type { FileEditorState } from './useFileEditor';

const CHANGED = 'This file changed since you opened it.';
const KEEP_ID = 'discard-dialog-keep';

/** The notice of a version clash; it stays until the user reloads. */
function ConflictNotice(props: { onCopy: () => void; onReload: () => void }) {
  return (
    <div className="file-view-conflict" role="alert">
      <p>{CHANGED}</p>
      <div className="file-view-actions">
        <button type="button" className="button" onClick={props.onCopy}>
          Copy my text
        </button>
        <button type="button" className="button" onClick={props.onReload}>
          Reload latest
        </button>
      </div>
    </div>
  );
}

/** Save and Cancel. */
function EditorButtons({ editor }: { editor: FileEditorState }) {
  return (
    <div className="file-view-actions">
      <button
        type="submit"
        className="button button-primary"
        disabled={editor.saving || editor.conflict}
      >
        {editor.saving ? 'Saving…' : 'Save'}
      </button>
      <button type="button" className="button" disabled={editor.saving} onClick={editor.cancel}>
        Cancel
      </button>
    </div>
  );
}

/** The textarea: monospace, tabs kept, no spellcheck, autocorrect or autocapitalize. */
function EditorBox({ name, editor }: { name: string; editor: FileEditorState }) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <>
      <label htmlFor={id} className="visually-hidden">
        Contents of {name}
      </label>
      <textarea
        ref={box}
        id={id}
        className="file-view-textarea"
        value={editor.draft ?? ''}
        onChange={(event) => editor.setDraft(event.target.value)}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        autoComplete="off"
      />
    </>
  );
}

/** Props of FileEditor. */
export interface FileEditorProps {
  name: string;
  editor: FileEditorState;
  /** Drops the edits and fetches the latest file. */
  onReload: () => void;
}

/**
 * Plain-text editor: a monospace textarea with no spellcheck or autocorrect, Save and Cancel, the
 * save error and the version-clash notice.
 * @param props - the file name, the edit state and the reload action.
 * @returns the editor form.
 */
export function FileEditor({ name, editor, onReload }: FileEditorProps) {
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void editor.save();
  };
  return (
    <form className="file-view-editor" aria-busy={editor.saving} onSubmit={submit}>
      <EditorBox name={name} editor={editor} />
      {editor.conflict && <ConflictNotice onCopy={editor.copy} onReload={onReload} />}
      {editor.error && (
        <p role="alert" className="field-error">
          {editor.error}
        </p>
      )}
      <EditorButtons editor={editor} />
    </form>
  );
}

/**
 * Asks before unsaved changes are thrown away; Keep editing has the initial focus.
 * @param props - what to run on Discard and on Keep editing.
 * @returns the modal.
 */
export function DiscardDialog(props: { onDiscard: () => void; onKeep: () => void }) {
  return (
    <SettingsModal
      title="Discard your changes?"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${KEEP_ID}`}
      onClose={props.onKeep}
    >
      <div className="new-agent">
        <p className="settings-help">Your edits to this file are not saved.</p>
        <div className="new-agent-actions">
          <button id={KEEP_ID} type="button" className="button" onClick={props.onKeep}>
            Keep editing
          </button>
          <button type="button" className="button button-danger" onClick={props.onDiscard}>
            Discard
          </button>
        </div>
      </div>
    </SettingsModal>
  );
}

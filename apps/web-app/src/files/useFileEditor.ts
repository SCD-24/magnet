import { useCallback, useEffect, useRef, useState } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { ApiError, isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { describeFileError } from './actions';
import { saveType } from './filePreview';
import type { ReadyView } from './useFileView';
import { useHoldFile } from './useSharedRoute';

const VERSION_MISMATCH = 'version_mismatch';
const SAVED = 'Saved';
const COPIED = 'Copied';
const COPY_FAILED = "Couldn't copy. Select the text and copy it yourself.";

/** What a confirmed discard goes on to do. */
export type DiscardNext = 'cancel' | 'back';

/** Inputs of useFileEditor. */
export interface FileEditorInput {
  api: SharedFilesApi;
  path: string;
  /** The shown file; undefined while it is not ready. */
  view?: ReadyView;
  onSaved: (text: string, row: SharedFile) => void;
  onUnauthorized: () => void;
  /** Leaves the viewer. */
  onBack: () => void;
}

function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.reason === VERSION_MISMATCH;
}

/** The edit session: draft text, the version it was opened at, and how the last save went. */
function useEditSession() {
  const [draft, setDraft] = useState<string | undefined>();
  const [opened, setOpened] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [status, setStatus] = useState('');
  const [confirm, setConfirm] = useState<DiscardNext | undefined>();
  const stop = useCallback(() => {
    setDraft(undefined);
    setError('');
    setConflict(false);
    setConfirm(undefined);
  }, []);
  return {
    ...{ draft, setDraft, opened, setOpened, saving, setSaving, error, setError },
    ...{ conflict, setConflict, status, setStatus, confirm, setConfirm, stop },
  };
}

type Session = ReturnType<typeof useEditSession>;

/** Sends the draft with If-Match of the version the editor opened; never without it. */
function useSave(input: FileEditorInput, s: Session) {
  const sending = useRef(false);
  const { api, path, view, onSaved, onUnauthorized } = input;
  return async (): Promise<void> => {
    if (s.draft === undefined || !view || sending.current || s.conflict) return;
    sending.current = true;
    s.setSaving(true);
    s.setError('');
    const blob = new Blob([s.draft], { type: saveType(view.contentType) });
    try {
      const row = await api.uploadSharedFile(path, blob, { replaceVersion: s.opened });
      onSaved(s.draft, row);
      s.stop();
      s.setStatus(SAVED);
    } catch (failure) {
      if (isUnauthorized(failure)) onUnauthorized();
      else if (isConflict(failure)) s.setConflict(true);
      else s.setError(describeFileError(failure, 'save the file'));
    } finally {
      sending.current = false;
      s.setSaving(false);
    }
  };
}

/** Ctrl/Cmd+S saves while editing. */
function useSaveShortcut(editing: boolean, save: () => void): void {
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => {
    if (!editing) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [editing]);
}

/** Warns before the tab closes while there are unsaved changes. */
function useUnloadWarning(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return undefined;
    const onUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [dirty]);
}

/**
 * Edit state of a text file: start, change, save (with If-Match), cancel or leave with a
 * confirmation when there are unsaved changes (browser back and forward ask too), Ctrl/Cmd+S,
 * the tab-close warning and the version-clash notice.
 * @param input - client, path, the shown file and callbacks.
 * @returns the edit state and its actions.
 */
export function useFileEditor(input: FileEditorInput) {
  const s = useEditSession();
  const { view } = input;
  const editing = s.draft !== undefined;
  const dirty = editing && s.draft !== view?.text;
  const save = useSave(input, s);
  useSaveShortcut(editing, () => void save());
  useUnloadWarning(dirty);
  useHoldFile(dirty, input.path, () => s.setConfirm('back'));
  const start = (): void => {
    if (!view) return;
    s.setDraft(view.text ?? '');
    s.setOpened(view.row.version);
    s.setStatus('');
  };
  const copy = (): void => {
    Promise.resolve(s.draft ?? '')
      .then((text) => navigator.clipboard.writeText(text))
      .then(
        () => s.setStatus(COPIED),
        () => s.setStatus(COPY_FAILED),
      );
  };
  return { ...s, editing, dirty, save, start, copy, ...leaveActions(input, s, dirty) };
}

/** Cancel and Back, each asking first when there are unsaved changes. */
function leaveActions(input: FileEditorInput, s: Session, dirty: boolean) {
  const cancel = (): void => (dirty ? s.setConfirm('cancel') : s.stop());
  const back = (): void => (dirty ? s.setConfirm('back') : input.onBack());
  const discard = (): void => {
    const next = s.confirm;
    s.stop();
    if (next === 'back') input.onBack();
  };
  return { cancel, back, discard, keepEditing: () => s.setConfirm(undefined) };
}

/** Edit state and actions returned by useFileEditor. */
export type FileEditorState = ReturnType<typeof useFileEditor>;

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isUnauthorized, tooManyActionsCopy, type Agent } from '../api';
import type { AgentSetupState, SetupItem, SetupPreview, SetupsApi } from './setupsApi';
import { useLoad } from './useLoad';

const HTTP_CONFLICT = 409;
/** Codes after which the agent's definition may have changed, so its setup is read again. */
const RELOAD_CODES: ReadonlySet<string> = new Set([
  'setup_skills_failed',
  'unknown_tool',
  'tool_not_approved',
  'tool_kind_unsupported',
  'unknown_action',
  'connection_write_not_enabled',
]);
/** Shown when an apply or remove met a newer definition of the agent. */
export const SETUP_CHANGED =
  'This agent changed since its setup was loaded. The setup was reloaded; check it and try again.';
const CHANGE_FAILED = 'Could not change the setup. Try again.';
const PREVIEW_FAILED = 'Could not load what this setup changes. Try again.';
const SAVE_FAILED = 'Could not save the setup. Try again.';
const LIMIT_TEXT = 'You have reached the most saved setups. Delete one to save another.';

/** Inputs of {@link useSetup}. */
export interface UseSetupProps {
  api: Pick<
    SetupsApi,
    'listSetups' | 'saveSetup' | 'getAgentSetup' | 'previewSetup' | 'applySetup' | 'removeSetup'
  >;
  agent: Agent;
  onUnauthorized: () => void;
  /** Called after a setup was applied or removed. */
  onChanged: () => void;
}

/** Status line of the section: a polite message, or an alert after a failure. */
export interface SetupNotice {
  text: string;
  failed: boolean;
}

type Notify = (notice: SetupNotice | null) => void;

/** The server's message of an error body, or '' when it has none. */
function serverMessage(body: unknown): string {
  const message = (body as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
}

/**
 * What a failed apply or remove shows, whether the setup is read again, and whether the sections
 * beside it are told the agent changed (the setup was saved even though the change failed).
 */
function failureOf(error: unknown): { text: string; reload: boolean; changed: boolean } {
  if (!(error instanceof ApiError)) return { text: CHANGE_FAILED, reload: false, changed: false };
  if (error.status === HTTP_CONFLICT) return { text: SETUP_CHANGED, reload: true, changed: false };
  const refused = tooManyActionsCopy(error);
  if (refused) return { text: refused, reload: false, changed: false };
  if (!RELOAD_CODES.has(error.reason))
    return { text: CHANGE_FAILED, reload: false, changed: false };
  return { text: serverMessage(error.body) || CHANGE_FAILED, reload: true, changed: true };
}

/** Reads the agent's setup once; a result after `live` went false is dropped. */
function readSetup(
  props: UseSetupProps,
  live: { current: boolean },
  done: (next: AgentSetupState) => void,
  failed: () => void,
): void {
  const { api, agent, onUnauthorized } = props;
  new Promise<AgentSetupState>((resolve) => resolve(api.getAgentSetup(agent.id))).then(
    (next) => live.current && done(next),
    (error: unknown) => {
      if (!live.current) return;
      if (isUnauthorized(error)) onUnauthorized();
      failed();
    },
  );
}

/** The agent's setup, read on mount and on `reload`; a failed read keeps what is shown. */
function useAgentSetupState(props: UseSetupProps) {
  const [state, setState] = useState<AgentSetupState | null>(null);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  const latest = useRef(props);
  latest.current = props;
  const reload = useCallback(
    (): void => readSetup(latest.current, live, setState, () => setFailed(true)),
    [],
  );
  useEffect(() => {
    live.current = true;
    reload();
    return () => {
      live.current = false;
    };
  }, [reload]);
  return { state, failed, setState, reload };
}

type SetupStateLoad = ReturnType<typeof useAgentSetupState>;

/** The listed setups with the ones saved here appended; null while loading or after a failure. */
function useSetupsList(props: UseSetupProps) {
  const { api, agent, onUnauthorized } = props;
  const load = useLoad(() => api.listSetups(), agent.id, onUnauthorized);
  const [saved, setSaved] = useState<SetupItem[]>([]);
  const setups = load.data ? [...load.data, ...saved] : null;
  return { setups, add: (item: SetupItem) => setSaved((all) => [...all, item]) };
}

/** The picked setup and what applying it would change; a newer pick discards an older preview. */
function usePreview(props: UseSetupProps, notify: Notify) {
  const [picked, setPicked] = useState('');
  const [preview, setPreview] = useState<SetupPreview | null>(null);
  const latest = useRef('');
  const pick = (key: string): void => {
    latest.current = key;
    setPicked(key);
    setPreview(null);
    if (key === '') return;
    props.api.previewSetup(props.agent.id, key).then(
      (next) => latest.current === key && setPreview(next),
      (error: unknown) => {
        if (latest.current !== key) return;
        if (isUnauthorized(error)) props.onUnauthorized();
        else notify({ text: PREVIEW_FAILED, failed: true });
      },
    );
  };
  return { picked, preview, pick };
}

/** Handles a failed apply or remove; resolves true when the setup is read again. */
function changeFailed(error: unknown, props: UseSetupProps, notify: Notify, reload: () => void) {
  if (isUnauthorized(error)) {
    props.onUnauthorized();
    return false;
  }
  const failure = failureOf(error);
  notify({ text: failure.text, failed: true });
  if (failure.reload) reload();
  if (failure.changed) props.onChanged();
  return failure.reload;
}

type Call = (version: number) => Promise<AgentSetupState>;

/** Runs one apply or remove at the shown definition version; resolves true once it settled. */
function useChange(props: UseSetupProps, loaded: SetupStateLoad, notify: Notify) {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = async (call: Call, done: (next: AgentSetupState) => string): Promise<boolean> => {
    const version = loaded.state?.definitionVersion;
    if (running.current || version === undefined) return false;
    running.current = true;
    setBusy(true);
    notify(null);
    try {
      const next = await call(version);
      loaded.setState(next);
      notify({ text: done(next), failed: false });
      props.onChanged();
      return true;
    } catch (error) {
      return changeFailed(error, props, notify, loaded.reload);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, run };
}

function saveFailedText(error: unknown): string {
  return error instanceof ApiError && error.reason === 'setup_limit' ? LIMIT_TEXT : SAVE_FAILED;
}

/** Saves the agent's current tools, skills and sub-agent setting as a new setup. */
function useSaveAs(props: UseSetupProps, add: (item: SetupItem) => void, notify: Notify) {
  const [saving, setSaving] = useState(false);
  const save = async (title: string, description: string): Promise<boolean> => {
    setSaving(true);
    notify(null);
    try {
      const item = await props.api.saveSetup({ title, description, fromAgent: props.agent.id });
      add(item);
      notify({ text: `${item.title} was saved as a setup.`, failed: false });
      return true;
    } catch (error) {
      if (isUnauthorized(error)) props.onUnauthorized();
      else notify({ text: saveFailedText(error), failed: true });
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { saving, save };
}

/** Apply of the previewed setup, Remove setup and Re-apply of the current one. */
function useActions(props: UseSetupProps, loaded: SetupStateLoad, notify: Notify) {
  const { api, agent } = props;
  const change = useChange(props, loaded, notify);
  const preview = usePreview(props, notify);
  const settle = (settled: boolean): void => {
    if (settled) preview.pick('');
  };
  const applyKey = (key: string): Promise<boolean> =>
    change.run(
      (version) => api.applySetup(agent.id, key, version),
      (next) => `${next.title} is now this agent's setup.`,
    );
  const apply = (): void => void (preview.preview && applyKey(preview.preview.key).then(settle));
  const reapply = (): void => void (loaded.state?.key && applyKey(loaded.state.key));
  const remove = (): void =>
    void change
      .run(
        (version) => api.removeSetup(agent.id, version),
        () => 'The setup was removed.',
      )
      .then(settle);
  return { ...preview, busy: change.busy, apply, reapply, remove };
}

/**
 * State and actions of the Setup section: the agent's setup, the setups to pick from, the preview
 * of the picked one, apply, remove, re-apply and save as setup. A 409, a failed skill write or a
 * refused grant reads the agent's setup again.
 * @param props - the setups client, the agent and the callbacks.
 * @returns the section state.
 */
export function useSetup(props: UseSetupProps) {
  const [notice, setNotice] = useState<SetupNotice | null>(null);
  const loaded = useAgentSetupState(props);
  const list = useSetupsList(props);
  const actions = useActions(props, loaded, setNotice);
  const saveAs = useSaveAs(props, list.add, setNotice);
  const hidden = loaded.state === null && loaded.failed;
  return { state: loaded.state, hidden, setups: list.setups, notice, ...actions, ...saveAs };
}

/** What {@link useSetup} returns. */
export type SetupSectionState = ReturnType<typeof useSetup>;

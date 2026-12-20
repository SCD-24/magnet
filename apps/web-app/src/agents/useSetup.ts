import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isUnauthorized, tooManyActionsCopy, type Agent } from '../api';
import type { AgentSetupState, SetupItem, SetupPreview, SetupsApi } from './setupsApi';
import { useLoad } from './useLoad';

const HTTP_CONFLICT = 409;
const RELOAD_CODES: ReadonlySet<string> = new Set([
  'setup_skills_failed',
  'unknown_tool',
  'tool_not_approved',
  'tool_kind_unsupported',
  'unknown_action',
  'connection_write_not_enabled',
]);
export const SETUP_CHANGED =
  'This agent changed since its setup was loaded. The setup was reloaded; check it and try again.';
const CHANGE_FAILED = 'Could not change the setup. Try again.';
const PREVIEW_FAILED = 'Could not load what this setup changes. Try again.';
const SAVE_FAILED = 'Could not save the setup. Try again.';
const LIMIT_TEXT = 'You have reached the most saved setups. Delete one to save another.';

export interface UseSetupProps {
  api: Pick<
    SetupsApi,
    'listSetups' | 'saveSetup' | 'getAgentSetup' | 'previewSetup' | 'applySetup' | 'removeSetup'
  >;
  agent: Agent;
  onUnauthorized: () => void;
  onChanged: () => void;
}

export interface SetupNotice {
  text: string;
  failed: boolean;
}

type Notify = (notice: SetupNotice | null) => void;

function serverMessage(body: unknown): string {
  const message = (body as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
}

function failureOf(error: unknown): { text: string; reload: boolean; changed: boolean } {
  if (!(error instanceof ApiError)) return { text: CHANGE_FAILED, reload: false, changed: false };
  if (error.status === HTTP_CONFLICT) return { text: SETUP_CHANGED, reload: true, changed: false };
  const refused = tooManyActionsCopy(error);
  if (refused) return { text: refused, reload: false, changed: false };
  if (!RELOAD_CODES.has(error.reason))
    return { text: CHANGE_FAILED, reload: false, changed: false };
  return { text: serverMessage(error.body) || CHANGE_FAILED, reload: true, changed: true };
}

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

function useSetupsList(props: UseSetupProps) {
  const { api, agent, onUnauthorized } = props;
  const load = useLoad(() => api.listSetups(), agent.id, onUnauthorized);
  const [saved, setSaved] = useState<SetupItem[]>([]);
  const setups = load.data ? [...load.data, ...saved] : null;
  return { setups, add: (item: SetupItem) => setSaved((all) => [...all, item]) };
}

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

export function useSetup(props: UseSetupProps) {
  const [notice, setNotice] = useState<SetupNotice | null>(null);
  const loaded = useAgentSetupState(props);
  const list = useSetupsList(props);
  const actions = useActions(props, loaded, setNotice);
  const saveAs = useSaveAs(props, list.add, setNotice);
  const hidden = loaded.state === null && loaded.failed;
  return { state: loaded.state, hidden, setups: list.setups, notice, ...actions, ...saveAs };
}

export type SetupSectionState = ReturnType<typeof useSetup>;

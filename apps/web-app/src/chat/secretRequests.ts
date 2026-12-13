import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import {
  alignedValues,
  headerValuesComplete,
  isSecretAuthError,
  type SecretEntry,
  type SecretsApi,
} from '../secretsApi';
import type { ChatState } from './chatTypes';
import { formatHandle } from './handle';

/**
 * How often the pending secrets are read while a task runs. The worker inserts a pending row in
 * the middle of a turn and emits no event for it, and step.model_call only fires when the step
 * ends, so a long tool loop would otherwise show no card until it finished.
 */
export const SECRET_POLL_MS = 10_000;
/**
 * The shortest gap between two reads that thread changes ask for. Every stream event changes the
 * thread, so a card may show up to this late; a steady stream still reads once per gap.
 */
export const SECRET_THROTTLE_MS = 1_000;
/** Name of the agent when the summary names none this client knows. */
const UNKNOWN_AGENT = 'An agent';

/**
 * The secrets a thread's agents asked for: a row whose task the thread knows, or whose threadId
 * (the server's, from the task's task.created) is this thread, so a request of a task older than
 * the loaded history still shows. Filtering here, not when the list arrives, means a row read
 * before its task.created (or before the history loaded) shows as soon as the task is known.
 * @param rows - the pending secrets of the user.
 * @param tasks - ids of the thread's tasks.
 * @param threadId - the thread or room; undefined until it is known.
 * @returns the rows of this thread.
 */
export function secretsOfThread(
  rows: SecretSummary[],
  tasks: string[],
  threadId?: string,
): SecretSummary[] {
  const mine = (row: SecretSummary): boolean => threadId !== undefined && row.threadId === threadId;
  return rows.filter((row) => row.taskId !== null && (tasks.includes(row.taskId) || mine(row)));
}

/**
 * The display name of the agent that asked for a secret.
 * @param agents - the agents this client knows.
 * @param agentId - the summary's requestedByAgent.
 * @returns the @handle, or a generic name when the agent is unknown.
 */
export function secretAgentName(agents: Agent[], agentId: string | null): string {
  const agent = agents.find((candidate) => candidate.id === agentId);
  return agent ? formatHandle(agent.handle) : UNKNOWN_AGENT;
}

/**
 * The path prefixes a secret serves, for display.
 * @param row - the secret.
 * @returns the prefixes, comma separated, or 'Any path'.
 */
export function secretPrefixesText(row: SecretSummary): string {
  return row.pathPrefixes.length === 0 ? 'Any path' : row.pathPrefixes.join(', ');
}

/**
 * The agents a secret is attached to, for display. An empty list means no agent can use it.
 * @param row - the secret.
 * @param agents - the agents this client knows.
 * @returns the @handles, comma separated, or 'No agents'.
 */
export function secretAgentsText(row: SecretSummary, agents: Agent[]): string {
  if (row.agentIds.length === 0) return 'No agents';
  return row.agentIds.map((id) => secretAgentName(agents, id)).join(', ');
}

/**
 * Whether a secret is attached to the one agent that asked for it and nobody else.
 * @param row - the secret.
 * @returns true when its only agent is the requester.
 */
export function isOnlyRequester(row: SecretSummary): boolean {
  return row.agentIds.length === 1 && row.agentIds[0] === row.requestedByAgent;
}

/** Changes on what the thread really receives: tasks, replies and any event of a running turn. */
function refreshKey({ tasks, pending, turns, activity }: ChatState): string {
  return [tasks.length, pending.length, turns.length, activity].join('/');
}

/** Reads the pending secrets; only the latest read may answer, and none after unmount. */
function useSecretList(secrets: SecretsApi, onUnauthorized: () => void) {
  const [rows, setRows] = useState<SecretSummary[]>([]);
  const latest = useRef(0);
  const refresh = useCallback(() => {
    latest.current += 1;
    const ticket = latest.current;
    secrets
      .list({ status: 'pending' })
      .then((list) => {
        if (ticket === latest.current) setRows(list);
      })
      .catch((error: unknown) => {
        if (ticket === latest.current && isSecretAuthError(error)) onUnauthorized();
      });
  }, [secrets, onUnauthorized]);
  useEffect(
    () => () => {
      latest.current += 1;
    },
    [],
  );
  return { rows, setRows, refresh };
}

/**
 * Reads at once on mount; after that a change of `key` starts one trailing read
 * SECRET_THROTTLE_MS later unless one is already pending. A throttle, not a debounce: the pending
 * timer lives in a ref and a later change never postpones it, so a steady stream still reads.
 */
function useThrottledRefresh(key: string, refresh: () => void): void {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(false);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      latestRefresh.current();
      return;
    }
    if (timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      latestRefresh.current();
    }, SECRET_THROTTLE_MS);
  }, [refresh, key]);
  useEffect(() => () => clearPending(timer), []);
}

/** Cancels a pending throttled read. */
function clearPending(timer: { current: ReturnType<typeof setTimeout> | null }): void {
  if (timer.current !== null) clearTimeout(timer.current);
  timer.current = null;
}

/** Reads on mount and, throttled, on changes of the thread, and on a timer while a task runs. */
function useRefreshSchedule(state: ChatState, refresh: () => void): void {
  useThrottledRefresh(refreshKey(state), refresh);
  const { working } = state;
  useEffect(() => {
    if (!working) return undefined;
    const timer = setInterval(refresh, SECRET_POLL_MS);
    return () => clearInterval(timer);
  }, [working, refresh]);
}

/** A row saved here can still be in a list the server answered before the save. */
function withoutSaved(rows: SecretSummary[], saved: SecretSummary[]): SecretSummary[] {
  return rows.filter((row) => !saved.some((held) => held.id === row.id));
}

/** What useSecretRequests returns. */
export interface SecretRequests {
  /** Secrets of this thread still waiting for a value. */
  requests: SecretSummary[];
  /** Secrets saved here; they stay on show after leaving the pending list. */
  saved: SecretSummary[];
  markSaved: (row: SecretSummary) => void;
  /** Drops a secret from the chat: dismissed, or its saved message closed. */
  forget: (id: string) => void;
}

/**
 * The secret requests of one thread. Holds no secret value: only summaries pass through here.
 * @param secrets - secrets client.
 * @param state - the thread's chat state.
 * @param onUnauthorized - called when the session ended.
 * @param threadId - the thread or room; undefined until it is known.
 * @returns the rows to show and how to change them.
 */
export function useSecretRequests(
  secrets: SecretsApi,
  state: ChatState,
  onUnauthorized: () => void,
  threadId?: string,
): SecretRequests {
  const { rows, setRows, refresh } = useSecretList(secrets, onUnauthorized);
  const [saved, setSaved] = useState<SecretSummary[]>([]);
  useRefreshSchedule(state, refresh);
  const leave = (id: string, keep: (held: SecretSummary[]) => SecretSummary[]): void => {
    setSaved(keep);
    setRows((current) => current.filter((row) => row.id !== id));
    refresh();
  };
  return {
    requests: secretsOfThread(withoutSaved(rows, saved), state.tasks, threadId),
    saved,
    markSaved: (row) => leave(row.id, (current) => [...current, row]),
    forget: (id) => leave(id, (current) => current.filter((row) => row.id !== id)),
  };
}

/** The parts of a secret that decide which inputs its value needs. */
export type SecretShape = Pick<SecretSummary, 'scheme' | 'injections'>;

/** What was typed, by one value and by header position. */
export interface SecretDraft {
  value: string;
  values: string[];
}

/**
 * What to send for a secret: the one value, or one per header in order for `headers`.
 * @param row - the secret.
 * @param draft - what was typed.
 * @returns the entry for the client.
 */
export function enteredFor(row: SecretShape, draft: SecretDraft): SecretEntry {
  return row.scheme === 'headers' ? alignedValues(row.injections, draft.values) : draft.value;
}

/**
 * Whether what was typed can be sent.
 * @param row - the secret.
 * @param draft - what was typed.
 * @returns true when every input the secret needs is filled in well enough.
 */
export function entryComplete(row: SecretShape, draft: SecretDraft): boolean {
  return row.scheme === 'headers'
    ? headerValuesComplete(row.injections, draft.values)
    : draft.value !== '';
}

/** What is typed into a secret's form: one value, or one per header of a `headers` secret. */
export function useSecretDraft() {
  const [value, setValue] = useState('');
  const [values, setValues] = useState<string[]>([]);
  const clear = useCallback(() => {
    setValue('');
    setValues([]);
  }, []);
  return { value, setValue, values, setValues, clear };
}

/**
 * A Settings form's secret values. They live only in this hook's state and are cleared the moment
 * the form is submitted, before the call answers; `send` gets them as arguments and keeps nothing.
 * @param send - makes the call; resolves to null when it worked, else to the fixed text to show.
 * @param onDone - runs after a call that worked.
 * @returns the values, the error and busy flags, and the submit handler.
 */
export function useSecretValueEntry(
  send: (value: string, values: string[]) => Promise<string | null>,
  onDone: () => void,
) {
  const draft = useSecretDraft();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const { value, values } = draft;
    draft.clear();
    setBusy(true);
    const failed = await send(value, values);
    setBusy(false);
    setError(failed ?? '');
    if (failed === null) onDone();
  };
  return { ...draft, error, busy, submit };
}

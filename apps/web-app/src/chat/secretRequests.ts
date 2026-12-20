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

export const SECRET_POLL_MS = 10_000;
export const SECRET_THROTTLE_MS = 1_000;
const UNKNOWN_AGENT = 'An agent';

export function secretsOfThread(
  rows: SecretSummary[],
  tasks: string[],
  threadId?: string,
): SecretSummary[] {
  const mine = (row: SecretSummary): boolean => threadId !== undefined && row.threadId === threadId;
  return rows.filter((row) => row.taskId !== null && (tasks.includes(row.taskId) || mine(row)));
}

export function secretAgentName(agents: Agent[], agentId: string | null): string {
  const agent = agents.find((candidate) => candidate.id === agentId);
  return agent ? formatHandle(agent.handle) : UNKNOWN_AGENT;
}

export function secretPrefixesText(row: SecretSummary): string {
  return row.pathPrefixes.length === 0 ? 'Any path' : row.pathPrefixes.join(', ');
}

export function secretAgentsText(row: SecretSummary, agents: Agent[]): string {
  if (row.agentIds.length === 0) return 'No agents';
  return row.agentIds.map((id) => secretAgentName(agents, id)).join(', ');
}

export function isOnlyRequester(row: SecretSummary): boolean {
  return row.agentIds.length === 1 && row.agentIds[0] === row.requestedByAgent;
}

function refreshKey({ tasks, pending, turns, activity }: ChatState): string {
  return [tasks.length, pending.length, turns.length, activity].join('/');
}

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

function clearPending(timer: { current: ReturnType<typeof setTimeout> | null }): void {
  if (timer.current !== null) clearTimeout(timer.current);
  timer.current = null;
}

function useRefreshSchedule(state: ChatState, refresh: () => void): void {
  useThrottledRefresh(refreshKey(state), refresh);
  const { working } = state;
  useEffect(() => {
    if (!working) return undefined;
    const timer = setInterval(refresh, SECRET_POLL_MS);
    return () => clearInterval(timer);
  }, [working, refresh]);
}

function withoutSaved(rows: SecretSummary[], saved: SecretSummary[]): SecretSummary[] {
  return rows.filter((row) => !saved.some((held) => held.id === row.id));
}

export interface SecretRequests {
  requests: SecretSummary[];
  saved: SecretSummary[];
  markSaved: (row: SecretSummary) => void;
  forget: (id: string) => void;
}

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

export type SecretShape = Pick<SecretSummary, 'scheme' | 'injections'>;

export interface SecretDraft {
  value: string;
  values: string[];
}

export function enteredFor(row: SecretShape, draft: SecretDraft): SecretEntry {
  return row.scheme === 'headers' ? alignedValues(row.injections, draft.values) : draft.value;
}

export function entryComplete(row: SecretShape, draft: SecretDraft): boolean {
  return row.scheme === 'headers'
    ? headerValuesComplete(row.injections, draft.values)
    : draft.value !== '';
}

export function useSecretDraft() {
  const [value, setValue] = useState('');
  const [values, setValues] = useState<string[]>([]);
  const clear = useCallback(() => {
    setValue('');
    setValues([]);
  }, []);
  return { value, setValue, values, setValues, clear };
}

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

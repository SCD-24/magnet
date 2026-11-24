import { useCallback, useEffect, useState } from 'react';
import type { AgentBudgetDefault } from '@magnet/api-contract';
import { isUnauthorized, type Api } from '../api';
import { BudgetConflictError } from '../agentsApi';
import { parseUsd, usdInput } from '../agents/budgetDollars';

const LOAD_ERROR = 'Could not load the default budget.';
const SAVE_ERROR = 'Could not save the default budget. Try again.';
const CONFLICT_TEXT =
  'This default was changed somewhere else. The current value is shown below. Check it and save again.';

/** What one period's controls hold: "No limit" or a dollar amount typed as text. */
export interface Period {
  unlimited: boolean;
  text: string;
}

/** The editable daily and monthly limits. */
export interface Form {
  daily: Period;
  monthly: Period;
}

/** A parsed limit: micro-dollars (null = no limit), or an error message. */
export type Limit = { micros: number | null } | { error: string };

function periodOf(micros: number | null): Period {
  return micros === null
    ? { unlimited: true, text: '' }
    : { unlimited: false, text: usdInput(micros) };
}

/** Starts from the user's own default, else from the server default that applies. */
function formOf(data: AgentBudgetDefault): Form {
  const source = data.saved ? data : data.deployment;
  return { daily: periodOf(source.daily_usd_micros), monthly: periodOf(source.monthly_usd_micros) };
}

/**
 * Reads one period's controls as a limit.
 * @param period - the controls' state.
 * @returns micro-dollars (null for No limit) or the validation message.
 */
export function limitOf(period: Period): Limit {
  if (period.unlimited) return { micros: null };
  const parsed = parseUsd(period.text);
  return 'error' in parsed ? parsed : { micros: parsed.micros };
}

function useFail(apply: (next: AgentBudgetDefault) => void, onUnauthorized: () => void) {
  const [problem, setProblem] = useState('');
  const fail = useCallback(
    (error: unknown, fallback: string) => {
      if (isUnauthorized(error)) return onUnauthorized();
      if (error instanceof BudgetConflictError) {
        apply(error.budget as AgentBudgetDefault);
        return setProblem(CONFLICT_TEXT);
      }
      setProblem(fallback);
    },
    [apply, onUnauthorized],
  );
  return { problem, setProblem, fail };
}

function useLoaded(api: Api, onUnauthorized: () => void) {
  const [data, setData] = useState<AgentBudgetDefault | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const apply = useCallback((next: AgentBudgetDefault) => {
    setData(next);
    setForm(formOf(next));
  }, []);
  const failure = useFail(apply, onUnauthorized);
  const { fail } = failure;
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const loaded = await api.getAgentBudgetDefault();
        if (live) apply(loaded);
      } catch (error) {
        if (live) fail(error, LOAD_ERROR);
      }
    })();
    return () => {
      live = false;
    };
  }, [api, apply, fail]);
  return { data, form, setForm, apply, ...failure };
}

function useRunner(loaded: ReturnType<typeof useLoaded>) {
  const { setProblem, apply, fail } = loaded;
  const [status, setStatus] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async (done: string, call: () => Promise<AgentBudgetDefault>) => {
    setBusy(true);
    setProblem('');
    setStatus('');
    try {
      apply(await call());
      setTried(false);
      setStatus(done);
    } catch (error) {
      fail(error, SAVE_ERROR);
    } finally {
      setBusy(false);
    }
  };
  return { run, status, tried, setTried, busy };
}

/**
 * Loads the caller's default budget and saves or resets it; a 409 swaps in the current value.
 * @param api - backend.
 * @param onUnauthorized - called when the session expired.
 * @returns the loaded value, the editable form, messages and the save/reset actions.
 */
export function useBudgetDefault(api: Api, onUnauthorized: () => void) {
  const loaded = useLoaded(api, onUnauthorized);
  const { data, form } = loaded;
  const { run, setTried, ...state } = useRunner(loaded);
  const save = (): void => {
    if (!data || !form || state.busy) return;
    setTried(true);
    const daily = limitOf(form.daily);
    const monthly = limitOf(form.monthly);
    if ('error' in daily || 'error' in monthly) return;
    const body = { daily_usd_micros: daily.micros, monthly_usd_micros: monthly.micros };
    void run('Default budget saved.', () =>
      api.putAgentBudgetDefault({ ...body, expected_version: data.version }),
    );
  };
  const reset = (): void => {
    if (state.busy) return;
    void run('Now using the server default.', async () => {
      await api.deleteAgentBudgetDefault();
      return api.getAgentBudgetDefault();
    });
  };
  return { ...loaded, ...state, save, reset };
}

import { useId, useState, type FormEvent } from 'react';
import type { AgentBudget } from '@magnet/api-contract';
import { isUnauthorized, type Api } from '../api';
import { BudgetConflictError } from '../agentsApi';
import type { StreamFactory } from '../stream';
import { useRefreshOnStream } from './AgentUsageSection';
import { parseUsd, usdInput } from './budgetDollars';
import { formatCost } from './formatCost';
import { useLoad } from './useLoad';

/** Props of AgentBudgetSection. */
export interface AgentBudgetSectionProps {
  api: Pick<Api, 'getAgentBudget' | 'putAgentBudget' | 'deleteAgentBudget'>;
  agent: { id: string };
  onUnauthorized: () => void;
  /** Live stream; the spent amounts are fetched again once a task of this agent finishes. */
  stream?: StreamFactory;
}

type Period = 'daily' | 'monthly';

interface PeriodDraft {
  none: boolean;
  text: string;
}

type Draft = Record<Period, PeriodDraft>;
type Errors = Partial<Record<Period, string>>;
type Limits = Pick<AgentBudget, 'daily_usd_micros' | 'monthly_usd_micros'>;

const SOURCE_TEXT: Record<AgentBudget['source'], string> = {
  agent: 'Set for this agent',
  user_default: 'Your default',
  deployment_default: 'Server default',
  none: 'No limit',
};

const PERIOD_TEXT: Record<Period, { label: string; none: string }> = {
  daily: { label: 'Daily limit (USD)', none: 'No daily limit' },
  monthly: { label: 'Monthly limit (USD)', none: 'No monthly limit' },
};

const SAVE_FAILED = 'Could not save the spend limits. Try again.';
const RESET_FAILED = 'Could not switch to the default limits. Try again.';

function limitText(micros: number | null): string {
  return micros === null ? 'No limit' : formatCost(micros, true);
}

/** A spent amount; zero is shown as $0.00 even when some other call this month was unpriced. */
function spentText(micros: number, complete: boolean): string {
  return formatCost(micros, complete || micros === 0);
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Summary({ budget }: { budget: AgentBudget }) {
  const { effective, cost_complete: complete } = budget;
  return (
    <dl className="usage-totals">
      <Stat label="Daily limit" value={limitText(effective.daily_usd_micros)} />
      <Stat label="Monthly limit" value={limitText(effective.monthly_usd_micros)} />
      <Stat label="Limits from" value={SOURCE_TEXT[budget.source]} />
      <Stat label="Spent today" value={spentText(budget.spent_today_usd_micros, complete)} />
      <Stat label="Spent this month" value={spentText(budget.spent_month_usd_micros, complete)} />
    </dl>
  );
}

function periodDraft(micros: number | null): PeriodDraft {
  return micros === null ? { none: true, text: '' } : { none: false, text: usdInput(micros) };
}

/** The editor starts from the limits in force, whether the agent's own or a default. */
function draftOf(budget: AgentBudget): Draft {
  const { daily_usd_micros: daily, monthly_usd_micros: monthly } = budget.effective;
  return { daily: periodDraft(daily), monthly: periodDraft(monthly) };
}

function parsePeriod(draft: PeriodDraft): { micros: number | null } | { error: string } {
  return draft.none ? { micros: null } : parseUsd(draft.text);
}

/** The limits to save, or the error of each period that is not a valid amount. */
function parseDraft(draft: Draft): { errors: Errors; limits?: Limits } {
  const daily = parsePeriod(draft.daily);
  const monthly = parsePeriod(draft.monthly);
  const errors: Errors = {};
  if ('error' in daily) errors.daily = daily.error;
  if ('error' in monthly) errors.monthly = monthly.error;
  if ('error' in daily || 'error' in monthly) return { errors };
  return { errors, limits: { daily_usd_micros: daily.micros, monthly_usd_micros: monthly.micros } };
}

function conflictText(current: AgentBudget): string {
  const { daily_usd_micros: daily, monthly_usd_micros: monthly } = current.effective;
  const now = `${limitText(daily)} a day and ${limitText(monthly)} a month`;
  return `These limits were changed elsewhere and are now ${now}. Check your values and save again.`;
}

interface EditorDeps extends AgentBudgetSectionProps {
  budget: AgentBudget;
  onChange: (budget: AgentBudget) => void;
}

/** Runs one save or reset: shows its result, or the current budget and a notice on failure. */
function useAttempt(deps: EditorDeps) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const attempt = (call: () => Promise<AgentBudget>, failed: string, done: () => void): void => {
    setBusy(true);
    setNotice(null);
    call()
      .then((budget) => {
        deps.onChange(budget);
        done();
      })
      .catch((err: unknown) => {
        if (err instanceof BudgetConflictError) {
          deps.onChange(err.budget as AgentBudget);
          setNotice(conflictText(err.budget as AgentBudget));
          return;
        }
        if (isUnauthorized(err)) deps.onUnauthorized();
        setNotice(failed);
      })
      .finally(() => setBusy(false));
  };
  return { busy, notice, setNotice, attempt };
}

/** Removes the agent's own limits, then reads the budget its default now gives it. */
async function resetToDefault(api: AgentBudgetSectionProps['api'], agentId: string) {
  await api.deleteAgentBudget(agentId);
  return api.getAgentBudget(agentId);
}

/** The open draft (null while closed), its errors, and a change to one period. */
function useDraft() {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const update = (period: Period, change: Partial<PeriodDraft>): void =>
    setDraft((cur) => cur && { ...cur, [period]: { ...cur[period], ...change } });
  return { draft, setDraft, errors, setErrors, update };
}

function useBudgetEditor(deps: EditorDeps) {
  const { api, agent, budget } = deps;
  const { draft, setDraft, errors, setErrors, update } = useDraft();
  const run = useAttempt(deps);
  const open = (next: Draft | null): void => {
    setDraft(next);
    setErrors({});
    run.setNotice(null);
  };
  const save = (): void => {
    const parsed = draft && parseDraft(draft);
    setErrors(parsed?.errors ?? {});
    const limits = parsed?.limits;
    if (!limits) return;
    const body = { ...limits, timezone: budget.timezone, expected_version: budget.version };
    run.attempt(() => api.putAgentBudget(agent.id, body), SAVE_FAILED, close);
  };
  const close = (): void => open(null);
  const toDefault = (): void =>
    run.attempt(() => resetToDefault(api, agent.id), RESET_FAILED, close);
  const start = (): void => open(draftOf(budget));
  return { ...run, draft, errors, save, update, toDefault, start, cancel: close };
}

type Editor = ReturnType<typeof useBudgetEditor>;

interface PeriodProps {
  editor: Editor;
  period: Period;
  draft: Draft;
}

function AmountInput({ editor, period, draft, errorId }: PeriodProps & { errorId: string }) {
  const { none, text } = draft[period];
  const error = editor.errors[period];
  return (
    <label className="field">
      {PERIOD_TEXT[period].label}
      <input
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={text}
        disabled={none || editor.busy}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(e) => editor.update(period, { text: e.target.value })}
      />
    </label>
  );
}

function PeriodField({ editor, period, draft }: PeriodProps) {
  const errorId = useId();
  const { none } = draft[period];
  const error = editor.errors[period];
  return (
    <div>
      <AmountInput editor={editor} period={period} draft={draft} errorId={errorId} />
      <label className="settings-row">
        <input
          type="checkbox"
          checked={none}
          disabled={editor.busy}
          onChange={(e) => editor.update(period, { none: e.target.checked })}
        />
        {PERIOD_TEXT[period].none}
      </label>
      {error && (
        <p id={errorId} className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function BudgetForm({ editor, draft }: { editor: Editor; draft: Draft }) {
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    editor.save();
  };
  return (
    <form onSubmit={submit} noValidate aria-label="Edit spend limits">
      <PeriodField editor={editor} period="daily" draft={draft} />
      <PeriodField editor={editor} period="monthly" draft={draft} />
      <div className="settings-actions">
        <button type="button" className="button button-sm" onClick={editor.cancel}>
          Cancel
        </button>
        <button type="submit" className="button button-sm button-primary" disabled={editor.busy}>
          Save limits
        </button>
      </div>
    </form>
  );
}

function Actions({ editor, budget }: { editor: Editor; budget: AgentBudget }) {
  return (
    <div className="settings-actions">
      <button
        type="button"
        className="button button-sm"
        disabled={editor.busy}
        onClick={editor.start}
      >
        Edit limits
      </button>
      {budget.source === 'agent' && (
        <button
          type="button"
          className="button button-sm"
          disabled={editor.busy}
          onClick={editor.toDefault}
        >
          Use default
        </button>
      )}
    </div>
  );
}

function Notices({ editor }: { editor: Editor }) {
  return (
    <>
      {editor.busy && (
        <p role="status" className="settings-status">
          Saving…
        </p>
      )}
      {editor.notice && (
        <p className="field-error" role="alert">
          {editor.notice}
        </p>
      )}
    </>
  );
}

function Loaded(deps: EditorDeps) {
  const editor = useBudgetEditor(deps);
  return (
    <>
      <Summary budget={deps.budget} />
      {editor.draft ? (
        <BudgetForm editor={editor} draft={editor.draft} />
      ) : (
        <Actions editor={editor} budget={deps.budget} />
      )}
      <Notices editor={editor} />
    </>
  );
}

/** A budget saved or re-read here, shown until the loaded one it replaced is fetched again. */
interface Saved {
  from: AgentBudget;
  budget: AgentBudget;
}

function Body(props: AgentBudgetSectionProps) {
  const { api, agent, onUnauthorized, stream } = props;
  const load = useLoad(() => api.getAgentBudget(agent.id), agent.id, onUnauthorized);
  useRefreshOnStream(stream, agent.id, load.retry);
  const [saved, setSaved] = useState<Saved | null>(null);
  const loaded = load.data;
  if (load.failed) return <LoadFailed retry={load.retry} />;
  if (!loaded) {
    return (
      <p role="status" className="settings-status">
        Loading spend limits…
      </p>
    );
  }
  const budget = saved?.from === loaded ? saved.budget : loaded;
  const onChange = (next: AgentBudget): void => setSaved({ from: loaded, budget: next });
  return <Loaded {...props} budget={budget} onChange={onChange} />;
}

function LoadFailed({ retry }: { retry: () => void }) {
  return (
    <div>
      <p className="field-error" role="alert">
        Could not load spend limits.
      </p>
      <button type="button" className="button" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

/**
 * The agent's daily and monthly spend limits in dollars, where they come from, and what it spent
 * today and this month. Edits save the agent's own limits (a period may have no limit); Use default
 * removes them so the user's or the server's default applies. A save that lost a race shows the
 * current limits and asks to save again.
 * @param props - backend, the agent and unauthorized handler.
 * @returns the section.
 */
export function AgentBudgetSection(props: AgentBudgetSectionProps) {
  return (
    <section className="settings-section overview-section" aria-labelledby="budget-heading">
      <h3 id="budget-heading">Spend limits</h3>
      <Body {...props} />
    </section>
  );
}

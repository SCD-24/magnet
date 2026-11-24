import type { FormEvent } from 'react';
import type { AgentBudgetDefault } from '@magnet/api-contract';
import type { Api } from '../api';
import { formatUsd } from '../agents/budgetDollars';
import { limitOf, useBudgetDefault, type Form, type Period } from './useBudgetDefault';

interface PeriodFieldProps {
  name: 'daily' | 'monthly';
  title: string;
  period: Period;
  error: string;
  onChange: (next: Period) => void;
}

function ModeRadio(props: { name: string; label: string; checked: boolean; onPick: () => void }) {
  return (
    <label>
      <input type="radio" name={props.name} checked={props.checked} onChange={props.onPick} />{' '}
      {props.label}
    </label>
  );
}

function AmountInput({
  id,
  period,
  error,
  onChange,
}: Omit<PeriodFieldProps, 'name' | 'title'> & { id: string }) {
  return (
    <label className="field" htmlFor={id}>
      {`${id === 'agent-budget-daily' ? 'Daily' : 'Monthly'} limit in dollars`}
      <input
        id={id}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={period.text}
        disabled={period.unlimited}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => onChange({ ...period, text: event.target.value })}
      />
    </label>
  );
}

function ModeRadios({
  id,
  period,
  onChange,
}: Omit<PeriodFieldProps, 'name' | 'title' | 'error'> & { id: string }) {
  const name = `${id}-mode`;
  return (
    <div>
      <ModeRadio
        name={name}
        label="Limit"
        checked={!period.unlimited}
        onPick={() => onChange({ ...period, unlimited: false })}
      />{' '}
      <ModeRadio
        name={name}
        label="No limit"
        checked={period.unlimited}
        onPick={() => onChange({ ...period, unlimited: true })}
      />
    </div>
  );
}

function PeriodField(props: PeriodFieldProps) {
  const { name, title, period, error, onChange } = props;
  const id = `agent-budget-${name}`;
  return (
    <fieldset className="settings-fieldset">
      <legend>{title}</legend>
      <ModeRadios {...{ id, period, onChange }} />
      <AmountInput {...{ id, period, error, onChange }} />
      {error && (
        <p id={`${id}-error`} className="field-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

function Summary({ data }: { data: AgentBudgetDefault }) {
  const { daily_usd_micros: day, monthly_usd_micros: month, deployment } = data;
  const per = (a: number | null, b: number | null) =>
    `${formatUsd(a)} per day, ${formatUsd(b)} per month.`;
  return (
    <>
      <p>{`Server default: ${per(deployment.daily_usd_micros, deployment.monthly_usd_micros)}`}</p>
      <p>
        {data.saved
          ? `Your default: ${per(day, month)}`
          : 'You have not saved a default, so the server default applies.'}
      </p>
    </>
  );
}

interface BudgetFormProps {
  form: Form;
  tried: boolean;
  busy: boolean;
  saved: boolean;
  setForm: (update: (prev: Form | null) => Form | null) => void;
  onSave: () => void;
  onReset: () => void;
}

function Actions(props: Pick<BudgetFormProps, 'busy' | 'saved' | 'onReset'>) {
  return (
    <div className="settings-actions">
      <button type="submit" className="button button-primary" disabled={props.busy}>
        Save default budget
      </button>
      {props.saved && (
        <button type="button" className="button" disabled={props.busy} onClick={props.onReset}>
          Use server default
        </button>
      )}
    </div>
  );
}

function shownError(period: Period, tried: boolean): string {
  const limit = limitOf(period);
  return tried && 'error' in limit ? limit.error : '';
}

function Fields({ form, tried, setForm }: Pick<BudgetFormProps, 'form' | 'tried' | 'setForm'>) {
  const set = (key: keyof Form) => (next: Period) =>
    setForm((prev) => (prev ? { ...prev, [key]: next } : prev));
  const { daily, monthly } = form;
  return (
    <>
      <PeriodField
        name="daily"
        title="Daily limit"
        period={daily}
        error={shownError(daily, tried)}
        onChange={set('daily')}
      />
      <PeriodField
        name="monthly"
        title="Monthly limit"
        period={monthly}
        error={shownError(monthly, tried)}
        onChange={set('monthly')}
      />
    </>
  );
}

function BudgetForm(props: BudgetFormProps) {
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    props.onSave();
  };
  return (
    <form onSubmit={submit}>
      <Fields {...props} />
      <Actions {...props} />
    </form>
  );
}

/**
 * Account settings row: the default daily and monthly budget new agents start with.
 * @param props - backend and unauthorized handler.
 * @returns the section (row id `agent-budget`).
 */
export function AgentBudgetDefaultSettings(props: { api: Api; onUnauthorized: () => void }) {
  const b = useBudgetDefault(props.api, props.onUnauthorized);
  const { data, form } = b;
  return (
    <section id="agent-budget" className="settings-section" aria-labelledby="agent-budget-heading">
      <h3 id="agent-budget-heading">Default budget for agents</h3>
      <p className="settings-help">
        The spend limits a new agent of yours starts with. Dollars per day and per month.
      </p>
      {data && <Summary data={data} />}
      {data && form && (
        <BudgetForm {...b} form={form} saved={data.saved} onSave={b.save} onReset={b.reset} />
      )}
      {b.problem && (
        <p className="field-error" role="alert">
          {b.problem}
        </p>
      )}
      <p role="status" className="settings-status">
        {b.status}
      </p>
    </section>
  );
}

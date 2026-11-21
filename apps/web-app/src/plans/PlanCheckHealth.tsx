import type { ReactElement, ReactNode } from 'react';
import type { PlanCheckHealth as Health } from '@magnet/api-contract/plan-view';

/** Shown instead of the tables when the health of the checks could not be read. */
export const HEALTH_UNAVAILABLE_TEXT = 'Test health could not load.';
const NAME_CHARS = 80;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

type Ok = Extract<Health, { state: 'ok' }>;

/**
 * A duration in words: seconds with one decimal under a minute, else minutes and seconds.
 * @param ms - the duration in milliseconds.
 * @returns the text, such as `2.5 s` or `3 min 5 s`.
 */
export function formatDuration(ms: number): string {
  const seconds = ms / MS_PER_SECOND;
  if (seconds < SECONDS_PER_MINUTE) return `${seconds.toFixed(1)} s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / SECONDS_PER_MINUTE)} min ${whole % SECONDS_PER_MINUTE} s`;
}

/** A test name from the repository as text, cut with an ellipsis; the full name is the title. */
function TestName({ name }: { name: string }) {
  const cut = name.length > NAME_CHARS ? `${name.slice(0, NAME_CHARS)}…` : name;
  return (
    <td title={name}>
      <span className="plan-code">{cut}</span>
    </td>
  );
}

/** The scroll container of a table: named and keyboard focusable so it scrolls without a mouse. */
function TableScroll(props: { label: string; children: ReactNode }) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be keyboard focusable
    <div className="plan-table-scroll" role="group" aria-label={props.label} tabIndex={0}>
      {props.children}
    </div>
  );
}

/** One table of the health: a heading, the column names and a row per entry. */
function HealthTable(props: { title: string; columns: string[]; note?: string; rows: ReactRows }) {
  if (props.rows.length === 0) return null;
  return (
    <section aria-label={props.title}>
      <h5>{props.title}</h5>
      {props.note && <p className="plan-text">{props.note}</p>}
      <TableScroll label={`${props.title} table`}>
        <table className="plan-table">
          <thead>
            <tr>
              {props.columns.map((column) => (
                <th key={column} scope="col">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>{props.rows}</tbody>
        </table>
      </TableScroll>
    </section>
  );
}

type ReactRows = ReactElement[];

/** The slowest tests, with their check, usual time and run count. */
function SlowestTests({ tests }: { tests: Ok['slowest_tests'] }) {
  return (
    <HealthTable
      title="Slowest tests"
      columns={['Test', 'Check', 'Usual time', 'Runs']}
      rows={tests.map((t) => (
        <tr key={`${t.check_id}/${t.name}`}>
          <TestName name={t.name} />
          <td>{t.check_id}</td>
          <td className="plan-duration">{formatDuration(t.median_ms)}</td>
          <td>{t.runs}</td>
        </tr>
      ))}
    />
  );
}

/** The tests that passed only on a retry, with how often. */
function FlakyTests({ tests }: { tests: Ok['flaky_tests'] }) {
  return (
    <HealthTable
      title="Flaky tests"
      columns={['Test', 'Check', 'Flaky']}
      rows={tests.map((t) => (
        <tr key={`${t.check_id}/${t.name}`}>
          <TestName name={t.name} />
          <td>{t.check_id}</td>
          <td>{`flaky in ${t.flaky_runs} of ${t.runs} runs`}</td>
        </tr>
      ))}
    />
  );
}

/** The checks that passed only on the second run, with how often. */
function FlakyChecks({ checks }: { checks: Ok['flaky_checks'] }) {
  return (
    <HealthTable
      title="Flaky checks"
      columns={['Check', 'Passed only on the second run']}
      rows={checks.map((c) => (
        <tr key={c.check_id}>
          <td>{c.check_id}</td>
          <td>{`${c.flaky_runs} of ${c.runs} times`}</td>
        </tr>
      ))}
    />
  );
}

/** The checks whose last run went over their time budget. */
function OverBudget({ checks }: { checks: Ok['over_budget'] }) {
  return (
    <HealthTable
      title="Over their time budget"
      columns={['Check', 'Last run', 'Usual', 'Budget']}
      note="Change what happens under Settings, Development."
      rows={checks.map((c) => (
        <tr key={c.check_id}>
          <td>{c.check_id}</td>
          <td className="plan-duration">{formatDuration(c.last_ms)}</td>
          <td className="plan-duration">{formatDuration(c.median_ms)}</td>
          <td className="plan-duration">{formatDuration(c.budget_ms)}</td>
        </tr>
      ))}
    />
  );
}

/** The four tables of an `ok` health, each only when it has rows. */
function Tables({ health }: { health: Ok }) {
  return (
    <>
      <SlowestTests tests={health.slowest_tests} />
      <FlakyTests tests={health.flaky_tests} />
      <FlakyChecks checks={health.flaky_checks} />
      <OverBudget checks={health.over_budget} />
    </>
  );
}

/**
 * How the repository's checks have been running: slowest and flaky tests, flaky checks and
 * checks over their time budget. Test names are repository text and are shown as plain text.
 * @param props - the health from the checks view, when there is one.
 * @returns a closed disclosure with the tables, a line when the health could not load, or nothing.
 */
export function PlanCheckHealth({ health }: { health?: Health }) {
  if (!health) return null;
  if (health.state === 'unavailable') return <p className="plan-text">{HEALTH_UNAVAILABLE_TEXT}</p>;
  const lists = [health.slowest_tests, health.flaky_tests, health.flaky_checks, health.over_budget];
  if (lists.every((list) => list.length === 0)) return null;
  return (
    <details className="plan-section">
      <summary>Test health</summary>
      <p className="plan-text">From the last runs of this repository&apos;s checks.</p>
      <Tables health={health} />
    </details>
  );
}

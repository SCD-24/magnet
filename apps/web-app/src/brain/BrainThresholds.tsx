import type { BrainThreshold, BrainThresholdChange } from '@magnet/api-contract';
import { type ReactNode, useState } from 'react';
import { ApiError } from '../api';
import { SettingsSection } from '../settings/SettingsPage';
import type { BrainData, Context } from './brainState';
import { thresholdLabel } from './thresholdLabels';

/** Shown when a lock or unlock fails without a reason from the server. */
export const THRESHOLD_FAILED = 'That did not work. Try again.';
/** Shown when the typed lock value is not a number. */
export const NOT_A_NUMBER = 'Enter a number.';
const COLUMNS = ['Setting', 'Value', 'Floor', 'Ceiling', 'Lock'];

/** The server's own words for a failure, else a plain line. */
function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const body = error.body as { message?: unknown } | null;
    if (typeof body?.message === 'string' && body.message !== '') return body.message;
  }
  return THRESHOLD_FAILED;
}

interface RowProps {
  row: BrainThreshold;
  ctx: Context;
}

/** The change a row performs; errors stay with the row. */
function useRowActions({ row, ctx }: RowProps) {
  const [error, setError] = useState('');
  const [typing, setTyping] = useState<string | null>(null);
  const attempt = async (call: () => Promise<unknown>): Promise<void> => {
    try {
      await ctx.brain.run(call);
      setError('');
      setTyping(null);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const lock = (): Promise<void> => {
    const value = Number(typing);
    if (typing === null || typing.trim() === '' || !Number.isFinite(value)) {
      setError(NOT_A_NUMBER);
      return Promise.resolve();
    }
    return attempt(() => ctx.api.lockThreshold?.(row.name, value) ?? Promise.resolve());
  };
  const unlock = (): Promise<void> =>
    attempt(() => ctx.api.unlockThreshold?.(row.name) ?? Promise.resolve());
  return { error, typing, setTyping, setError, lock, unlock };
}

type Actions = ReturnType<typeof useRowActions>;

function LockEditor({ row, actions }: { row: BrainThreshold; actions: Actions }) {
  const label = thresholdLabel(row.name);
  const id = `brain-threshold-${row.name}`;
  const cancel = (): void => {
    actions.setTyping(null);
    actions.setError('');
  };
  return (
    <div className="field">
      <label htmlFor={id}>{`Lock value for ${label}`}</label>
      <input
        id={id}
        type="number"
        value={actions.typing ?? ''}
        min={row.floor}
        max={row.ceiling}
        step="any"
        onChange={(e) => actions.setTyping(e.target.value)}
      />
      <RowButton label={`Save lock for ${label}`} text="Save lock" onClick={actions.lock} />
      <RowButton label={`Cancel lock for ${label}`} text="Cancel" onClick={cancel} />
    </div>
  );
}

interface RowButtonProps {
  label: string;
  text: string;
  onClick: () => void | Promise<void>;
}

function RowButton({ label, text, onClick }: RowButtonProps) {
  return (
    <button
      type="button"
      className="button button-sm"
      aria-label={label}
      onClick={() => void onClick()}
    >
      {text}
    </button>
  );
}

/**
 * One lock control per row: a toggle button whose pressed state is the lock. Pressing it on a
 * locked row unlocks; on an unlocked row it opens the lock editor at the current value.
 */
function LockToggle({ row, actions }: { row: BrainThreshold; actions: Actions }) {
  const label = thresholdLabel(row.name);
  return (
    <button
      type="button"
      className="button button-sm threshold-lock"
      aria-label={`Lock ${label}`}
      aria-pressed={row.locked}
      onClick={() => (row.locked ? void actions.unlock() : actions.setTyping(String(row.value)))}
    >
      <span aria-hidden="true">{row.locked ? '🔒' : '🔓'}</span>
      Lock
    </button>
  );
}

function Action({ row, actions }: { row: BrainThreshold; actions: Actions }) {
  return (
    <>
      {actions.typing === null ? (
        <LockToggle row={row} actions={actions} />
      ) : (
        <LockEditor row={row} actions={actions} />
      )}
      {actions.error !== '' && (
        <p className="field-error" role="alert">
          {actions.error}
        </p>
      )}
    </>
  );
}

function Row({ row, ctx }: RowProps) {
  const actions = useRowActions({ row, ctx });
  return (
    <tr>
      <th scope="row">{thresholdLabel(row.name)}</th>
      <td data-label="Value">{row.value}</td>
      <td data-label="Floor">{row.floor}</td>
      <td data-label="Ceiling">{row.ceiling}</td>
      <td data-label="Lock">
        <Action row={row} actions={actions} />
      </td>
    </tr>
  );
}

function ChangeLog({ changes }: { changes: BrainThresholdChange[] }) {
  return (
    <details>
      <summary>Recent changes</summary>
      {changes.length === 0 ? (
        <p className="system-description">No changes yet.</p>
      ) : (
        <ul>
          {changes.map((c) => (
            <li key={c.id}>
              {`${thresholdLabel(c.name)}: ${c.old_value} → ${c.new_value}, ${c.reason} `}
              <time dateTime={c.at}>{new Date(c.at).toLocaleString()}</time>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/** The sideways scroll area; focusable so keyboard users can scroll it at narrow widths. */
function ScrollArea({ children }: { children: ReactNode }) {
  return (
    // A scrollable region must be reachable by keyboard.
    <div
      className="settings-table-scroll"
      role="region"
      aria-label="Learning thresholds table"
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
    >
      {children}
    </div>
  );
}

function Table({ rows, ctx }: { rows: BrainThreshold[]; ctx: Context }) {
  return (
    <ScrollArea>
      <table className="settings-table">
        <caption className="visually-hidden">Learning thresholds</caption>
        <thead>
          <tr>
            {COLUMNS.map((name) => (
              <th key={name} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <Row key={row.name} row={row} ctx={ctx} />
          ))}
        </tbody>
      </table>
    </ScrollArea>
  );
}

/**
 * The brain's tunable numbers with their safe range, a lock per number and the recent changes.
 * Nothing shows when the api has no threshold calls or the numbers could not be read.
 * @param props - the loaded data and the page context.
 * @returns the section, or nothing.
 */
export function Thresholds({ data, ctx }: { data: BrainData; ctx: Context }) {
  const { thresholds, thresholdChanges } = data;
  if (thresholds === undefined || !ctx.api.lockThreshold || !ctx.api.unlockThreshold) return null;
  return (
    <SettingsSection
      title="Learning thresholds"
      headingId="brain-thresholds"
      description="The brain adjusts these numbers itself, slowly, and never outside the floor and ceiling shown. Lock one to keep it where you want it."
    >
      {thresholds.length === 0 ? (
        <p className="system-description">No thresholds learned yet.</p>
      ) : (
        <Table rows={thresholds} ctx={ctx} />
      )}
      {thresholdChanges !== undefined && <ChangeLog changes={thresholdChanges} />}
    </SettingsSection>
  );
}

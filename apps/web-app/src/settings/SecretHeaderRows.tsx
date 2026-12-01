import { useEffect, useRef } from 'react';
import { SecretValueField } from '../chat/SecretRequestCard';
import {
  MAX_SECRET_HEADERS,
  MIN_SECRET_HEADERS,
  MIN_SECRET_VALUE_LENGTH,
  NEW_HEADER_ROW,
  type SecretHeaderRow,
} from '../secretsApi';

const HELP = `Add ${MIN_SECRET_HEADERS} to ${MAX_SECRET_HEADERS} headers with different names. At least one must be secret. Secret values need at least ${MIN_SECRET_VALUE_LENGTH} characters.`;

const HELP_ID = 'secret-add-headers-help';

/** Props of SecretHeaderRows. */
export interface SecretHeaderRowsProps {
  rows: SecretHeaderRow[];
  /** One typed value per row. */
  values: string[];
  onChange: (rows: SecretHeaderRow[], values: string[]) => void;
}

interface RowFieldsProps {
  number: number;
  row: SecretHeaderRow;
  value: string;
  removable: boolean;
  onEdit: (row: SecretHeaderRow, value: string) => void;
  onRemove: () => void;
}

function NameField({
  id,
  row,
  onName,
}: {
  id: string;
  row: SecretHeaderRow;
  onName: (n: string) => void;
}) {
  return (
    <label className="field" htmlFor={id}>
      Header name
      <input
        id={id}
        type="text"
        value={row.name}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onName(event.target.value)}
      />
    </label>
  );
}

function RowControls({ number, row, value, removable, onEdit, onRemove }: RowFieldsProps) {
  return (
    <div className="settings-row">
      <label className="room-add-option">
        <input
          type="checkbox"
          checked={row.secret}
          onChange={(event) => onEdit({ ...row, secret: event.target.checked }, value)}
        />
        Secret
      </label>
      <button type="button" className="button button-sm" disabled={!removable} onClick={onRemove}>
        Remove<span className="visually-hidden"> header {number}</span>
      </button>
    </div>
  );
}

function RowFields(props: RowFieldsProps) {
  const { number, row, value, onEdit } = props;
  const id = `secret-add-header-${String(number)}`;
  return (
    <fieldset className="settings-fieldset">
      <legend>Header {number}</legend>
      <NameField id={`${id}-name`} row={row} onName={(name) => onEdit({ ...row, name }, value)} />
      <SecretValueField
        id={`${id}-value`}
        label="Value"
        value={value}
        error=""
        masked={row.secret}
        onChange={(text) => onEdit(row, text)}
      />
      <RowControls {...props} />
    </fieldset>
  );
}

/** The list with one entry replaced. */
function replaced<T>(list: T[], at: number, next: T): T[] {
  return list.map((old, index) => (index === at ? next : old));
}

/** The list without one entry. */
function without<T>(list: T[], at: number): T[] {
  return list.filter((_old, index) => index !== at);
}

function RowList(props: SecretHeaderRowsProps & { onRemove: (at: number) => void }) {
  const { rows, values, onChange, onRemove } = props;
  return rows.map((row, at) => (
    <RowFields
      key={at}
      number={at + 1}
      row={row}
      value={values[at] ?? ''}
      removable={rows.length > MIN_SECRET_HEADERS}
      onEdit={(next, text) => onChange(replaced(rows, at, next), replaced(values, at, text))}
      onRemove={() => onRemove(at)}
    />
  ));
}

/**
 * Focus for after a removal: the pressed button leaves or turns disabled, and the Add button,
 * which a removal always leaves usable, takes it once the new rows are on screen.
 */
function useFocusAfterRemove(count: number) {
  const add = useRef<HTMLButtonElement>(null);
  const removed = useRef(false);
  useEffect(() => {
    if (!removed.current) return;
    removed.current = false;
    add.current?.focus();
  }, [count]);
  return { add, mark: () => (removed.current = true) };
}

/**
 * The header rows of a new `headers` secret: name, value and whether it is secret, with rows
 * added and removed within the limits. Controlled.
 * @param props - rows, their values and the change callback.
 * @returns the fields.
 */
export function SecretHeaderRows({ rows, values, onChange }: SecretHeaderRowsProps) {
  const focus = useFocusAfterRemove(rows.length);
  const remove = (at: number): void => {
    focus.mark();
    onChange(without(rows, at), without(values, at));
  };
  return (
    <fieldset className="settings-fieldset" aria-describedby={HELP_ID}>
      <legend>Headers</legend>
      <p id={HELP_ID} className="settings-help">
        {HELP}
      </p>
      <RowList {...{ rows, values, onChange }} onRemove={remove} />
      <button
        ref={focus.add}
        type="button"
        className="button button-sm"
        disabled={rows.length >= MAX_SECRET_HEADERS}
        onClick={() => onChange([...rows, NEW_HEADER_ROW], [...values, ''])}
      >
        Add header
      </button>
    </fieldset>
  );
}

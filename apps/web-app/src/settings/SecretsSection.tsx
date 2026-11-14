import { useCallback, useEffect, useRef, useState } from 'react';
import type { SecretScheme, SecretStatus, SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent, Api } from '../api';
import { SecretValueInput } from '../chat/SecretRequestCard';
import { secretAgentName, useSecretValueEntry } from '../chat/secretRequests';
import {
  BASE_SECRET_FIELDS,
  NO_SECRET_FIELDS,
  SCHEME_SECRET_FIELDS,
  canAddSecret,
  createSecretBody,
  isSecretAuthError,
  secretErrorText,
  type SecretFields,
  type SecretFieldSpec,
  type SecretsApi,
} from '../secretsApi';
import { RevokeButton, SecretDeleteButton } from './SecretDeleteButton';
import { SecretRoutingEdit } from './SecretRoutingEdit';
import { RoutingCells, SecretRoutingFields, routingInvalid } from './SecretRoutingFields';

/** A compile error here means the contract gained a scheme this form does not offer. */
const SCHEME_LABELS: Record<SecretScheme, string> = {
  bearer: 'Bearer token',
  basic: 'Basic sign-in (username and password)',
  header: 'Custom header',
};
const SCHEMES = Object.keys(SCHEME_LABELS) as SecretScheme[];
const STATUS_LABELS: Record<SecretStatus, string> = {
  pending: 'Waiting for a value',
  set: 'Set',
  revoked: 'Revoked',
};
const COLUMNS = ['Name', 'Host', 'Prefixes', 'Agents', 'Status', 'Requested by', 'Actions'];
const NOT_AN_AGENT = '—';
/** Runs a write: resolves to null when it worked, else to the fixed text to show. */
type Run = (call: () => Promise<unknown>, done: string) => Promise<string | null>;

interface Control {
  rows: SecretSummary[] | null;
  loadFailed: boolean;
  status: string;
  agents: Agent[];
  reload: () => void;
  run: Run;
}

/** The agents, only to name who asked; without them a row falls back to a generic name. */
function useAgents(api: Api): Agent[] {
  const [agents, setAgents] = useState<Agent[]>([]);
  useEffect(() => {
    api
      .listAgents({ includeArchived: true })
      .then((page) => setAgents(page.agents))
      .catch(() => undefined);
  }, [api]);
  return agents;
}

/** Loads the secrets; only the latest read may answer. */
function useSecretRows(secrets: SecretsApi, onUnauthorized: () => void) {
  const [rows, setRows] = useState<SecretSummary[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const latest = useRef(0);
  const reload = useCallback(() => {
    latest.current += 1;
    const ticket = latest.current;
    setLoadFailed(false);
    secrets
      .list()
      .then((list) => {
        if (ticket === latest.current) setRows(list);
      })
      .catch((error: unknown) => {
        if (ticket !== latest.current) return;
        if (isSecretAuthError(error)) onUnauthorized();
        else setLoadFailed(true);
      });
  }, [secrets, onUnauthorized]);
  useEffect(() => reload(), [reload]);
  return { rows, loadFailed, reload };
}

function useControl(api: Api, secrets: SecretsApi, onUnauthorized: () => void): Control {
  const loaded = useSecretRows(secrets, onUnauthorized);
  const agents = useAgents(api);
  const [status, setStatus] = useState('');
  const run: Run = async (call, done) => {
    setStatus('');
    try {
      await call();
      setStatus(done);
      loaded.reload();
      return null;
    } catch (error) {
      if (!isSecretAuthError(error)) return secretErrorText(error);
      onUnauthorized();
      return '';
    }
  };
  return { ...loaded, agents, status, run };
}

export interface RowProps {
  row: SecretSummary;
  secrets: SecretsApi;
  control: Control;
}

function ValueForm({ row, secrets, control, onClose }: RowProps & { onClose: () => void }) {
  const send = (entered: string) =>
    control.run(() => secrets.setValue(row.id, entered), 'Value saved.');
  const entry = useSecretValueEntry(send, onClose);
  const blocked = entry.busy || entry.value === '';
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.querySelector('input')?.focus(), []);
  return (
    <form ref={form} onSubmit={(event) => void entry.submit(event)}>
      <SecretValueInput
        id={`secret-${row.id}-value`}
        label={`New value for ${row.name}`}
        entry={entry}
      />
      <div className="settings-actions">
        <button type="submit" className="button button-primary" disabled={blocked}>
          Save<span className="visually-hidden"> {row.name}</span>
        </button>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Open or closed; closing gives focus back to the button that opened the form. */
function useValueForm() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  useEffect(() => {
    if (open || !restore.current) return;
    restore.current = false;
    button.current?.focus();
  }, [open]);
  const close = (): void => {
    restore.current = true;
    setOpen(false);
  };
  return { open, show: () => setOpen(true), close, button };
}

function RowActions(props: RowProps) {
  const { row } = props;
  const form = useValueForm();
  if (form.open) return <ValueForm {...props} onClose={form.close} />;
  return (
    <div className="settings-actions">
      <button ref={form.button} type="button" className="button" onClick={form.show}>
        {row.status === 'set' ? 'Replace value' : 'Set value'}
        <span className="visually-hidden"> {row.name}</span>
      </button>
      <SecretRoutingEdit {...props} />
      <RevokeButton {...props} />
    </div>
  );
}

function requestedBy(agents: Agent[], agentId: string | null): string {
  return agentId === null ? NOT_AN_AGENT : secretAgentName(agents, agentId);
}

function SecretRow(props: RowProps) {
  const { row, control } = props;
  return (
    <tr>
      <td>{row.name}</td>
      <td>{row.host}</td>
      <RoutingCells row={row} agents={control.agents} />
      <td>{STATUS_LABELS[row.status]}</td>
      <td>{requestedBy(control.agents, row.requestedByAgent)}</td>
      <td>
        {row.status === 'revoked' ? <SecretDeleteButton {...props} /> : <RowActions {...props} />}
      </td>
    </tr>
  );
}

function ColumnHeads() {
  return (
    <tr>
      {COLUMNS.map((title) => (
        <th key={title} scope="col">
          {title}
        </th>
      ))}
    </tr>
  );
}

function SecretTable({
  rows,
  secrets,
  control,
}: Omit<RowProps, 'row'> & { rows: SecretSummary[] }) {
  if (rows.length === 0) return <p className="settings-empty">No secrets yet</p>;
  return (
    <div className="settings-table-scroll">
      <table className="settings-table">
        <caption className="visually-hidden">Secrets</caption>
        <thead>
          <ColumnHeads />
        </thead>
        <tbody>
          {rows.map((row) => (
            <SecretRow key={row.id} {...{ row, secrets, control }} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface TextFieldProps {
  id: string;
  label: string;
  value: string;
  help?: string;
  onChange: (value: string) => void;
}

function TextField({ id, label, value, help, onChange }: TextFieldProps) {
  return (
    <>
      <label className="field" htmlFor={id}>
        {label}
        <input
          id={id}
          type="text"
          value={value}
          required
          autoComplete="off"
          spellCheck={false}
          aria-describedby={help ? `${id}-help` : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {help && (
        <p id={`${id}-help`} className="settings-help">
          {help}
        </p>
      )}
    </>
  );
}

function SchemeSelect({
  value,
  onChange,
}: {
  value: SecretScheme;
  onChange: (s: SecretScheme) => void;
}) {
  return (
    <label className="field" htmlFor="secret-add-scheme">
      How it is sent
      <select
        id="secret-add-scheme"
        value={value}
        onChange={(event) => onChange(event.target.value as SecretScheme)}
      >
        {SCHEMES.map((scheme) => (
          <option key={scheme} value={scheme}>
            {SCHEME_LABELS[scheme]}
          </option>
        ))}
      </select>
    </label>
  );
}

type SetFields = (change: Partial<SecretFields>) => void;

function FieldsFor({
  specs,
  fields,
  set,
}: {
  specs: SecretFieldSpec[];
  fields: SecretFields;
  set: SetFields;
}) {
  return specs.map(({ key, label, help }) => (
    <TextField
      key={key}
      id={`secret-add-${key}`}
      label={label}
      value={fields[key]}
      help={help}
      onChange={(text) => set({ [key]: text })}
    />
  ));
}

function AddFields(props: { fields: SecretFields; set: SetFields; agents: Agent[] }) {
  const { fields, set, agents } = props;
  return (
    <>
      <FieldsFor specs={BASE_SECRET_FIELDS} fields={fields} set={set} />
      <SchemeSelect value={fields.scheme} onChange={(scheme) => set({ scheme })} />
      <FieldsFor specs={SCHEME_SECRET_FIELDS[fields.scheme]} fields={fields} set={set} />
      <SecretRoutingFields host={fields.host} agents={agents} value={fields} onChange={set} />
    </>
  );
}

/**
 * Adds a secret. The other fields stay on a failure so they can be corrected; the value does not
 * (see useSecretValueEntry).
 */
function AddForm({ secrets, control }: Omit<RowProps, 'row'>) {
  const [fields, setFields] = useState(NO_SECRET_FIELDS);
  const send = (entered: string) =>
    control.run(() => secrets.create(createSecretBody(fields, entered)), 'Secret added.');
  const entry = useSecretValueEntry(send, () => setFields(NO_SECRET_FIELDS));
  const set: SetFields = (change) => setFields({ ...fields, ...change });
  return (
    <form onSubmit={(event) => void entry.submit(event)}>
      <h4>Add a secret</h4>
      <AddFields fields={fields} set={set} agents={control.agents} />
      <SecretValueInput id="secret-add-value" label="Value" entry={entry} />
      <button
        type="submit"
        className="button button-primary"
        disabled={
          entry.busy || !canAddSecret(fields, entry.value) || routingInvalid(fields, fields.host)
        }
      >
        Add secret
      </button>
    </form>
  );
}

function LoadError({ retry }: { retry: () => void }) {
  return (
    <div className="settings-actions">
      <p className="field-error" role="alert">
        Could not load your secrets.
      </p>
      <button type="button" className="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

function SecretsBody({
  secrets,
  api,
  onUnauthorized,
}: SecretsSectionProps & { secrets: SecretsApi }) {
  const control = useControl(api, secrets, onUnauthorized);
  const { rows, loadFailed, status } = control;
  return (
    <section id="secrets" className="settings-section" aria-labelledby="secrets-heading">
      <h3 id="secrets-heading">Secrets</h3>
      {loadFailed && <LoadError retry={control.reload} />}
      {rows === null && !loadFailed && <p className="settings-help">Loading…</p>}
      {rows !== null && <SecretTable rows={rows} secrets={secrets} control={control} />}
      <AddForm secrets={secrets} control={control} />
      <p role="status" aria-live="polite" className="settings-status">
        {status}
      </p>
    </section>
  );
}

/** Props of SecretsSection. */
export interface SecretsSectionProps {
  api: Api;
  onUnauthorized: () => void;
}

/**
 * The user's secrets: name, host, routing, status and who asked, with add, set or replace value,
 * edit routing, revoke, and delete of a revoked record, each after a confirm. Renders nothing without a secrets client.
 * @param props - backend and unauthorized handler.
 * @returns the section.
 */
export function SecretsSection(props: SecretsSectionProps) {
  const { secrets } = props.api;
  if (!secrets) return null;
  return <SecretsBody {...props} secrets={secrets} />;
}

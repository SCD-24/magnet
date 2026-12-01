import { useCallback, useEffect, useRef, useState } from 'react';
import type { SecretStatus, SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent, Api } from '../api';
import { SecretEntryFields } from '../chat/SecretRequestCard';
import {
  enteredFor,
  entryComplete,
  secretAgentName,
  useSecretValueEntry,
} from '../chat/secretRequests';
import { isSecretAuthError, secretErrorText, type SecretsApi } from '../secretsApi';
import { SecretAddForm } from './SecretAddForm';
import { RevokeButton, SecretDeleteButton } from './SecretDeleteButton';
import { SecretRoutingEdit } from './SecretRoutingEdit';
import { SecretHeaderValues } from './SecretHeaderValues';
import { RoutingCells } from './SecretRoutingFields';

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
  onUnauthorized: () => void;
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
  return { ...loaded, agents, status, run, onUnauthorized };
}

export interface RowProps {
  row: SecretSummary;
  secrets: SecretsApi;
  control: Control;
}

function ValueButtons(props: { name: string; blocked: boolean; onClose: () => void }) {
  return (
    <div className="settings-actions">
      <button type="submit" className="button button-primary" disabled={props.blocked}>
        Save<span className="visually-hidden"> {props.name}</span>
      </button>
      <button type="button" className="button" onClick={props.onClose}>
        Cancel
      </button>
    </div>
  );
}

function ValueForm({ row, secrets, control, onClose }: RowProps & { onClose: () => void }) {
  const send = (value: string, values: string[]) => {
    const entered = enteredFor(row, { value, values });
    return control.run(() => secrets.setValue(row.id, entered), 'Value saved.');
  };
  const entry = useSecretValueEntry(send, onClose);
  const blocked = entry.busy || !entryComplete(row, entry);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.querySelector('input')?.focus(), []);
  return (
    <form ref={form} onSubmit={(event) => void entry.submit(event)}>
      <SecretEntryFields
        id={`secret-${row.id}-value`}
        label={`New value for ${row.name}`}
        row={row}
        entry={entry}
      />
      <ValueButtons name={row.name} blocked={blocked} onClose={onClose} />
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
      <td>
        {row.name}
        {row.scheme === 'headers' && row.status !== 'revoked' && <SecretHeaderValues {...props} />}
      </td>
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
      <SecretAddForm secrets={secrets} control={control} />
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

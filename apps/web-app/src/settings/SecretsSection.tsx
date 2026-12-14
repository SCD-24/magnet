import { useCallback, useEffect, useRef, useState } from 'react';
import type { SecretStatus, SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent, Api } from '../api';
import { fetchAllAgents } from '../useSession';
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
import { SecretAskEachTime } from './SecretAskEachTime';
import { SecretRoutingEdit } from './SecretRoutingEdit';
import { SecretHeaderValues } from './SecretHeaderValues';
import { RoutingCells, activeAgentIds } from './SecretRoutingFields';
import { OffOnSharedBanner, StatusCellContent, WhereCellContent } from './WhereCell';
import { useSecretWhere, type WhereControl } from './useSecretWhere';
import type { StepUpState } from '../auth';
import { ROUTE_ABSENT_TEXT } from './secretWhereCopy';
import { InlineError } from '../states/InlineError';
import type { SecretWhereMap } from '../secretWhere';

const STATUS_LABELS: Record<SecretStatus, string> = {
  pending: 'Waiting for a value',
  set: 'Set',
  revoked: 'Revoked',
};
const COLUMNS = ['Name', 'Host', 'Prefixes', 'Agents', 'Status', 'Requested by', 'Actions'];
const WHERE_COLUMN = 'Where it works';
const EMPTY_TEXT =
  'No secrets yet. An agent asks for one when it needs it, or you can add one below.';
const WHERE_ERROR = "Couldn't check where your secrets work.";
const NOT_AN_AGENT = '—';
/**
 * Runs a write: resolves to null when it worked, else to the fixed text to show. `note` turns the
 * state read after the write into one more sentence for the status line.
 */
type Run = (
  call: () => Promise<unknown>,
  done: string,
  note?: (where: SecretWhereMap | null) => string,
) => Promise<string | null>;

interface Control {
  rows: SecretSummary[] | null;
  loadFailed: boolean;
  status: string;
  agents: Agent[];
  where: WhereControl;
  /** Opens an agent's Computer tab; absent when the app cannot. */
  onGiveOwn?: (agentId: string) => void;
  reload: () => void;
  run: Run;
  onUnauthorized: () => void;
  /** Starts a step-up sign-in (returning to Settings); absent when the app cannot. */
  stepUp?: ((state: StepUpState) => Promise<void>) | undefined;
}

/** The user's agents (all pages); starts empty while loading or if loading fails. */
function useAgents(api: Api): Agent[] {
  const [agents, setAgents] = useState<Agent[]>([]);
  useEffect(() => {
    let active = true;
    fetchAllAgents(api)
      .then((all) => {
        if (active) setAgents(all);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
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

/** The write runner: status line, reloads after a write, and the one sentence the new state adds. */
function useRunner(
  loaded: { reload: () => void },
  where: WhereControl,
  onUnauthorized: () => void,
) {
  const [status, setStatus] = useState('');
  const run: Run = async (call, done, note) => {
    setStatus('');
    try {
      await call();
      setStatus(done);
      loaded.reload();
      // The state is read again after any write, and the status says once what it now means.
      const extra = note?.(await where.reload()) ?? '';
      if (extra !== '') setStatus([done, extra].join(' '));
      return null;
    } catch (error) {
      if (!isSecretAuthError(error)) return secretErrorText(error);
      onUnauthorized();
      return '';
    }
  };
  return { status, run };
}

function useControl(
  api: Api,
  secrets: SecretsApi,
  onUnauthorized: () => void,
  onGiveOwn?: (agentId: string) => void,
  stepUp?: Control['stepUp'],
): Control {
  const loaded = useSecretRows(secrets, onUnauthorized);
  const where = useSecretWhere(secrets, onUnauthorized);
  const agents = useAgents(api);
  const runner = useRunner(loaded, where, onUnauthorized);
  return { ...loaded, ...runner, where, onGiveOwn, agents, onUnauthorized, stepUp };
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
      <SecretAskEachTime {...props} />
      <RevokeButton {...props} />
    </div>
  );
}

function requestedBy(agents: Agent[], agentId: string | null): string {
  return agentId === null ? NOT_AN_AGENT : secretAgentName(agents, agentId);
}

/** Ticks every non-archived agent; refuses when no active agents are loaded so W8 never wipes ticks. */
function checkAll({ row, secrets, control }: RowProps): Promise<string | null> {
  const agentIds = activeAgentIds(control.agents);
  if (agentIds.length === 0) return Promise.resolve('No active agents loaded to check.');
  const call = () => secrets.updateRouting(row.id, { agentIds });
  return control.run(call, `Every current agent can now use ${row.name}.`);
}

/** The "Where it works" cell; none while the server does not report it. */
function WhereCell(props: RowProps) {
  const { row, control } = props;
  const { where, agents, onGiveOwn } = control;
  if (where.phase === 'absent') return null;
  const onCheckAll = activeAgentIds(agents).length > 0 ? () => checkAll(props) : undefined;
  return (
    <td>
      <WhereCellContent
        {...{ row, agents, onGiveOwn, onCheckAll }}
        phase={where.phase}
        where={where.map[row.id]}
      />
    </td>
  );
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
      <WhereCell {...props} />
      <td>
        <StatusCellContent
          row={row}
          label={STATUS_LABELS[row.status]}
          where={control.where.phase === 'ready' ? control.where.map[row.id] : undefined}
        />
      </td>
      <td>{requestedBy(control.agents, row.requestedByAgent)}</td>
      <td>
        {row.status === 'revoked' ? <SecretDeleteButton {...props} /> : <RowActions {...props} />}
      </td>
    </tr>
  );
}

function ColumnHeads({ withWhere }: { withWhere: boolean }) {
  const agentsAt = COLUMNS.indexOf('Agents') + 1;
  const titles = withWhere
    ? [...COLUMNS.slice(0, agentsAt), WHERE_COLUMN, ...COLUMNS.slice(agentsAt)]
    : COLUMNS;
  return (
    <tr>
      {titles.map((title) => (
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
  if (rows.length === 0) return <p className="settings-empty">{EMPTY_TEXT}</p>;
  return (
    <div className="settings-table-scroll">
      <table className="settings-table secrets-table">
        <caption className="visually-hidden">Secrets</caption>
        <thead>
          <ColumnHeads withWhere={control.where.phase !== 'absent'} />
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

function WhereError({ where }: { where: Control['where'] }) {
  if (where.phase !== 'failed') return null;
  return (
    <InlineError
      message={WHERE_ERROR}
      onRetry={() => void where.reload()}
      retrying={where.retrying}
    />
  );
}

/** Above the table, only once the read answered: never a warning while loading or after a failure. */
function OffBanner({ rows, where }: { rows: SecretSummary[]; where: Control['where'] }) {
  if (where.phase !== 'ready') return null;
  return <OffOnSharedBanner rows={rows} map={where.map} />;
}

/** Under the table when this server cannot report where secrets work: say what is still true. */
function RouteAbsent({ rows, where }: { rows: SecretSummary[]; where: Control['where'] }) {
  if (where.phase !== 'absent' || rows.length === 0) return null;
  return <p className="settings-help">{ROUTE_ABSENT_TEXT}</p>;
}

/** A wide block: the page gives it the full column, not the readable text width. */
const SECTION_CLASS = 'settings-section settings-wide-block';

function SecretsBody({
  secrets,
  api,
  onUnauthorized,
  onOpenAgentComputer,
  stepUp,
}: SecretsSectionProps & { secrets: SecretsApi }) {
  const control = useControl(api, secrets, onUnauthorized, onOpenAgentComputer, stepUp);
  const { rows, loadFailed, status } = control;
  return (
    <section id="secrets" className={SECTION_CLASS} aria-labelledby="secrets-heading">
      <h3 id="secrets-heading">Secrets</h3>
      {loadFailed && <LoadError retry={control.reload} />}
      {rows === null && !loadFailed && <p className="settings-help">Loading…</p>}
      {rows !== null && <WhereError where={control.where} />}
      {rows !== null && <OffBanner rows={rows} where={control.where} />}
      {rows !== null && <SecretTable rows={rows} secrets={secrets} control={control} />}
      {rows !== null && <RouteAbsent rows={rows} where={control.where} />}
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
  /** Opens an agent's Computer tab, leaving Settings. Without it the page offers no such button. */
  onOpenAgentComputer?: (agentId: string) => void;
  /** Starts a step-up sign-in; turning "Ask me each time" off needs one. */
  stepUp?: ((state: StepUpState) => Promise<void>) | undefined;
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

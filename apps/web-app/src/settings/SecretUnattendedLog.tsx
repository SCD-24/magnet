import { useId, useState } from 'react';
import type { SecretActivityPage, SecretActivityRow } from '@magnet/api-contract/secrets';
import { dayOf } from '../chat/dayDivider';
import { timeOf } from '../chat/turnTime';
import type { RowProps } from './SecretsSection';

type Props = Pick<RowProps, 'row' | 'secrets'>;
type Phase = 'closed' | 'loading' | 'ready' | 'failed';

const LOAD_ERROR = 'Could not load activity.';
const EMPTY = 'No uses in the log.';
const HASH_HELP = 'A command is shown by a short code.';

export function whenText(at: string, now: Date = new Date()): string {
  const day = dayOf(at, now);
  const time = timeOf(at);
  if (!day || !time) return '';
  return `${day.label}, ${time.label}`;
}

function primary(row: SecretActivityRow): string {
  if (row.kind === 'changed')
    return `Turned ${row.to ? 'on' : 'off'} by ${row.byYou ? 'you' : 'another account'}`;
  if (row.routineName !== null) return `Used by "${row.routineName}" on ${row.host}`;
  if (row.routineGone) return `Used by a routine that was deleted on ${row.host}`;
  return `Used by a routine on ${row.host}`;
}

function Row({ row, focus }: { row: SecretActivityRow; focus: boolean }) {
  const time = timeOf(row.at);
  const ref = (el: HTMLLIElement | null) => {
    if (el && focus) el.focus();
  };
  return (
    <li ref={ref} tabIndex={-1} className="secret-activity-row">
      <span className="secret-activity-text">
        <span>{primary(row)}</span>
        {row.kind === 'used' && row.commandHash !== null && (
          <span className="secret-activity-hash">Command {row.commandHash}</span>
        )}
      </span>
      {time && (
        <time
          className="secret-activity-time"
          dateTime={time.iso}
          aria-label={new Date(row.at).toLocaleString()}
        >
          {whenText(row.at)}
        </time>
      )}
    </li>
  );
}

type Activity = ReturnType<typeof useActivity>;

interface Pages {
  rows: SecretActivityRow[];
  next: string | null;
  fresh: string | null;
}
const NO_PAGES: Pages = { rows: [], next: null, fresh: null };

function addPage(old: Pages, page: SecretActivityPage, first: boolean): Pages {
  const rows = first ? page.rows : [...old.rows, ...page.rows];
  return { rows, next: page.next, fresh: first ? null : (page.rows[0]?.id ?? null) };
}

function useActivity({ row, secrets }: Props) {
  const [phase, setPhase] = useState<Phase>('closed');
  const [pages, setPages] = useState<Pages>(NO_PAGES);
  const [pageFailed, setPageFailed] = useState(false);
  const load = async (before: string | null): Promise<void> => {
    if (secrets.unattendedActivity === undefined) return;
    const first = before === null;
    if (first) setPhase('loading');
    setPageFailed(false);
    try {
      const page = await secrets.unattendedActivity(row.id, first ? {} : { before });
      setPages((old) => addPage(old, page, first));
      setPhase('ready');
    } catch {
      if (first) setPhase('failed');
      else setPageFailed(true);
    }
  };
  const toggle = (): void => (phase === 'closed' ? void load(null) : setPhase('closed'));
  return { phase, ...pages, pageFailed, load, toggle };
}

function Failed({ a }: { a: Activity }) {
  return (
    <div className="settings-actions">
      <p className="field-error" role="alert">
        {LOAD_ERROR}
      </p>
      <button type="button" className="button" onClick={() => void a.load(null)}>
        Try again
      </button>
    </div>
  );
}

function Rows({ a, name }: { a: Activity; name: string }) {
  return (
    <>
      <ul className="secret-activity-list" aria-label={`Activity for ${name}`}>
        {a.rows.map((r) => (
          <Row key={r.id} row={r} focus={r.id === a.fresh} />
        ))}
      </ul>
      <p className="settings-help">{HASH_HELP}</p>
      {a.pageFailed && (
        <p className="field-error" role="alert">
          {LOAD_ERROR}
        </p>
      )}
      {a.next !== null && (
        <button type="button" className="button" onClick={() => void a.load(a.next)}>
          {a.pageFailed ? 'Try again' : 'Show more'}
        </button>
      )}
    </>
  );
}

function Body({ a, name }: { a: Activity; name: string }) {
  if (a.phase === 'loading')
    return (
      <p role="status" className="settings-help">
        Loading activity...
      </p>
    );
  if (a.phase === 'failed') return <Failed a={a} />;
  if (a.phase !== 'ready') return null;
  if (a.rows.length > 0) return <Rows a={a} name={name} />;
  return (
    <p role="status" className="settings-help">
      {EMPTY}
    </p>
  );
}

function Panel({ name, a }: { name: string; a: Activity }) {
  const id = useId();
  const panel = `${id}-panel`;
  return (
    <div className="secret-activity">
      <button
        type="button"
        className="button button-sm"
        aria-expanded={a.phase !== 'closed'}
        aria-controls={panel}
        onClick={a.toggle}
      >
        Activity<span className="visually-hidden"> for {name}</span>
      </button>
      <div id={panel} hidden={a.phase === 'closed'}>
        <Body a={a} name={name} />
      </div>
    </div>
  );
}

export function SecretUnattendedLog(props: Props) {
  const a = useActivity(props);
  if (props.row.status !== 'set' || props.secrets.unattendedActivity === undefined) return null;
  return <Panel name={props.row.name} a={a} />;
}

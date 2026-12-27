import { useEffect, useId, useRef, useState } from 'react';
import type { SecretActivityPage, SecretActivityRow } from '@magnet/api-contract/secrets';
import { dayOf } from '../chat/dayDivider';
import { timeOf } from '../chat/turnTime';
import type { RowProps } from './SecretsSection';

type Props = Pick<RowProps, 'row' | 'secrets'>;
type Phase = 'closed' | 'loading' | 'ready' | 'failed';

const LOAD_ERROR = 'Could not load activity.';
const EMPTY =
  "No activity yet. No routine has run a command that asks for this secret. Use on an agent's own computer, or by an agent that woke itself later from a chat, is not listed.";
const HASH_HELP = 'Each code stands for one command. The command text is not stored here.';

export function whenText(at: string, now: Date = new Date()): string {
  const day = dayOf(at, now);
  const time = timeOf(at);
  if (!day || !time) return '';
  return `${day.label}, ${time.label}`;
}

function primary(row: SecretActivityRow): string {
  if (row.kind === 'changed')
    return `Routines ${row.to ? 'allowed' : 'blocked'}${row.byYou ? ' by you' : ''}`;
  if (row.routineName !== null) return `Used by "${row.routineName}" on ${row.host}`;
  if (row.routineGone) return `Used by a routine that was deleted on ${row.host}`;
  return `Used by a routine on ${row.host}`;
}

function RowTime({ at }: { at: string }) {
  const time = timeOf(at);
  if (!time) return null;
  return (
    <time
      className="secret-activity-time"
      dateTime={time.iso}
      aria-label={new Date(at).toLocaleString()}
    >
      {whenText(at)}
    </time>
  );
}

function Row({ row, focus }: { row: SecretActivityRow; focus: boolean }) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <li ref={ref} tabIndex={-1} className="secret-activity-row">
      <span className="secret-activity-text">
        <span>{primary(row)}</span>
        {row.kind === 'used' && row.commandHash !== null && (
          <span className="secret-activity-hash">Command {row.commandHash}</span>
        )}
      </span>
      <RowTime at={row.at} />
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

function useActivityState() {
  const [phase, setPhase] = useState<Phase>('closed');
  const [pages, setPages] = useState<Pages>(NO_PAGES);
  const [pageFailed, setPageFailed] = useState(false);
  return { phase, setPhase, pages, setPages, pageFailed, setPageFailed };
}

type State = ReturnType<typeof useActivityState>;

async function fetchPage(
  st: State,
  get: () => Promise<SecretActivityPage>,
  first: boolean,
  current: () => boolean,
): Promise<void> {
  try {
    const page = await get();
    if (!current()) return;
    st.setPages((old) => addPage(old, page, first));
    st.setPhase('ready');
  } catch {
    if (!current()) return;
    if (first) st.setPhase('failed');
    else st.setPageFailed(true);
  }
}

function useActivity({ row, secrets }: Props) {
  const st = useActivityState();
  const latest = useRef(0);
  const load = async (before: string | null): Promise<void> => {
    const get = secrets.unattendedActivity;
    if (get === undefined) return;
    const first = before === null;
    const mine = ++latest.current;
    st.setPageFailed(false);
    if (first) st.setPhase('loading');
    await fetchPage(
      st,
      () => get(row.id, first ? {} : { before }),
      first,
      () => mine === latest.current,
    );
  };
  const close = (): void => {
    latest.current += 1;
    st.setPhase('closed');
  };
  const toggle = (): void => (st.phase === 'closed' ? void load(null) : close());
  return { phase: st.phase, ...st.pages, pageFailed: st.pageFailed, load, toggle };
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
        Loading activity…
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
        className="button"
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
  if (props.row.status === 'pending' || props.secrets.unattendedActivity === undefined) return null;
  return <Panel name={props.row.name} a={a} />;
}

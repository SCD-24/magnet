import type { ListStatus, PendingUser } from './adminApi';
import type { Load, Verb } from './usePeople';

interface DecideProps {
  verb: Verb;
  user: PendingUser;
  busy: string | null;
  onDecide: (verb: Verb) => void;
}

function DecideButton({ verb, user, busy, onDecide }: DecideProps) {
  const label = verb === 'approveUser' ? 'Approve' : 'Reject';
  return (
    <button
      type="button"
      className="button button-sm"
      disabled={busy === user.id}
      aria-label={`${label} ${user.username}`}
      onClick={() => onDecide(verb)}
    >
      {label}
    </button>
  );
}

interface RowProps {
  list: ListStatus;
  user: PendingUser;
  busy: string | null;
  decide: (list: ListStatus, user: PendingUser, verb: Verb) => void;
}

function PersonRow({ list, user, busy, decide }: RowProps) {
  const onDecide = (verb: Verb): void => decide(list, user, verb);
  return (
    <li>
      <span>
        {user.username} ({user.email}
        {!user.emailVerified && ' unverified'})
      </span>{' '}
      <DecideButton verb="approveUser" user={user} busy={busy} onDecide={onDecide} />
      {list === 'pending' && (
        <>
          {' '}
          <DecideButton verb="rejectUser" user={user} busy={busy} onDecide={onDecide} />
        </>
      )}
    </li>
  );
}

function Rows(props: Omit<RowProps, 'user'> & { users: PendingUser[] }) {
  const { users, ...rest } = props;
  return (
    <ul>
      {users.map((user) => (
        <PersonRow key={user.id} user={user} {...rest} />
      ))}
    </ul>
  );
}

/** Props of PeopleList. */
export interface PeopleListProps {
  list: ListStatus;
  title: string;
  state: Load;
  empty: string;
  busy: string | null;
  decide: RowProps['decide'];
}

interface ListsProps {
  pending: Load;
  rejected: Load;
  busy: string | null;
  decide: RowProps['decide'];
}

/** Both lists: pending sign-ups, then rejected ones. */
export function PeopleLists(props: ListsProps) {
  const { pending, rejected, ...shared } = props;
  return (
    <>
      <PeopleList
        list="pending"
        title="Pending sign-ups"
        state={pending}
        empty="No sign-ups are waiting."
        {...shared}
      />
      <PeopleList
        list="rejected"
        title="Rejected sign-ups"
        state={rejected}
        empty="No rejected sign-ups."
        {...shared}
      />
    </>
  );
}

/** One titled list of people with its loading, error and empty states. */
export function PeopleList({ list, title, state, empty, busy, decide }: PeopleListProps) {
  return (
    <div data-list={list}>
      <h3 tabIndex={-1} className="system-card-title">
        {title}
      </h3>
      {state.phase === 'loading' && <p>Loading…</p>}
      {state.phase === 'error' && <p role="alert">Could not load {title.toLowerCase()}.</p>}
      {state.phase === 'ready' && state.users.length === 0 && <p>{empty}</p>}
      {state.phase === 'ready' && state.users.length > 0 && (
        <Rows list={list} users={state.users} busy={busy} decide={decide} />
      )}
    </div>
  );
}

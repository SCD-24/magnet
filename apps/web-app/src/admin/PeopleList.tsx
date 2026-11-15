import type { ReactNode } from 'react';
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
      className={`button button-sm${verb === 'approveUser' ? ' button-primary' : ''}`}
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
    <li className="settings-row">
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
    <ul className="provider-list people-list">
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
  empty: ReactNode;
  busy: string | null;
  decide: RowProps['decide'];
}

/** The calm empty state of the Pending tab: a check mark and one sentence. */
export function PendingEmpty() {
  return (
    <p className="people-empty">
      <svg
        className="people-empty-icon"
        viewBox="0 0 24 24"
        width="20"
        height="20"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
      No one is waiting for approval.
    </p>
  );
}

/** One list of people with its loading, error and empty states; the heading is for focus only. */
export function PeopleList({ list, title, state, empty, busy, decide }: PeopleListProps) {
  return (
    <div data-list={list}>
      <h3 tabIndex={-1} className="visually-hidden">
        {title}
      </h3>
      {state.phase === 'loading' && <p>Loading…</p>}
      {state.phase === 'error' && (
        <p role="alert">Could not load the {title.toLowerCase()} list.</p>
      )}
      {state.phase === 'ready' && state.users.length === 0 && empty}
      {state.phase === 'ready' && state.users.length > 0 && (
        <Rows list={list} users={state.users} busy={busy} decide={decide} />
      )}
    </div>
  );
}

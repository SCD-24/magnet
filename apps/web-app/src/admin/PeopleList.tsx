import { useState, type ReactNode } from 'react';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import type { ListStatus, PendingUser } from './adminApi';
import type { Load, Verb } from './usePeople';

type EmailFilter = 'all' | 'unverified';

const DATE_FORMAT: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
};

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

function signedUpLabel(raw: string): string | null {
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString(undefined, DATE_FORMAT);
}

function PersonRow({ list, user, busy, decide }: RowProps) {
  const onDecide = (verb: Verb): void => decide(list, user, verb);
  const signedUp = signedUpLabel(user.signedUpAt);
  return (
    <li className="settings-row people-row">
      <div className="people-row-info">
        <span>
          {user.username} ({user.email}
          {!user.emailVerified && ' unverified'})
        </span>
        {signedUp && (
          <time className="people-row-date" dateTime={user.signedUpAt}>
            Requested {signedUp}
          </time>
        )}
      </div>
      <div className="app-actions">
        <DecideButton verb="approveUser" user={user} busy={busy} onDecide={onDecide} />
        {list === 'pending' && (
          <DecideButton verb="rejectUser" user={user} busy={busy} onDecide={onDecide} />
        )}
      </div>
    </li>
  );
}

function filterUsers(users: PendingUser[], query: string, filter: EmailFilter): PendingUser[] {
  const trimmed = query.trim().toLowerCase();
  return users.filter((user) => {
    if (filter === 'unverified' && user.emailVerified) return false;
    if (!trimmed) return true;
    return `${user.username} ${user.email}`.toLowerCase().includes(trimmed);
  });
}

function Rows(props: Omit<RowProps, 'user'> & { users: PendingUser[]; title: string }) {
  const { users, title, ...rest } = props;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<EmailFilter>('all');
  const unverified = users.filter((u) => !u.emailVerified).length;
  const visible = filterUsers(users, query, filter);
  const filters: FilterOption<EmailFilter>[] | undefined =
    unverified > 0
      ? [
          { id: 'all', label: 'All', count: users.length },
          { id: 'unverified', label: 'Unverified email', count: unverified },
        ]
      : undefined;
  const filtered = query.trim() !== '' || filter !== 'all';
  return (
    <>
      {users.length > 1 && (
        <SettingsFilterBar
          searchLabel={`Search ${title.toLowerCase()} sign-ups`}
          searchPlaceholder="Search by username or email…"
          query={query}
          onQueryChange={setQuery}
          filters={filters}
          activeFilter={filter}
          onFilterChange={setFilter}
          filterGroupLabel={`Filter ${title.toLowerCase()} sign-ups`}
          summary={filtered ? `Showing ${visible.length} of ${users.length}` : undefined}
        />
      )}
      {visible.length === 0 ? (
        <p className="settings-empty">No sign-ups match your filter.</p>
      ) : (
        <ul className="provider-list people-list">
          {visible.map((user) => (
            <PersonRow key={user.id} user={user} {...rest} />
          ))}
        </ul>
      )}
    </>
  );
}

export interface PeopleListProps {
  list: ListStatus;
  title: string;
  state: Load;
  empty: ReactNode;
  busy: string | null;
  decide: RowProps['decide'];
}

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
        <Rows list={list} title={title} users={state.users} busy={busy} decide={decide} />
      )}
    </div>
  );
}

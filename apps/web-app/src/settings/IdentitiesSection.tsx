import { useEffect, useRef, useState } from 'react';
import type { ChannelIdentity } from '../api';
import { kindLabel } from './labels';
import { SettingsFilterBar } from './SettingsFilterBar';
import type { Identities } from './useIdentities';

const CHANNEL_SEARCH_THRESHOLD = 4;

function EmptyState() {
  return (
    <div>
      <p className="settings-empty">No linked channels yet</p>
      <p className="settings-help">
        To link one, send <code>link</code> to the bot in Slack, Teams, email or SMS. It replies
        with a code. Enter that code above.
      </p>
    </div>
  );
}

interface RowProps {
  identity: ChannelIdentity;
  onDefault: (id: string) => void;
  onUnlink: (id: string) => void;
}

interface ConfirmProps {
  name: string;
  onYes: () => void;
  onNo: () => void;
}

function ConfirmUnlink({ name, onYes, onNo }: ConfirmProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div role="group" aria-label={`Confirm unlinking ${name}`} className="settings-confirm">
      <span>Unlink {name}?</span>
      <button type="button" className="button button-deny" onClick={onYes}>
        Confirm unlink
      </button>
      <button ref={cancel} type="button" className="button" onClick={onNo}>
        Cancel
      </button>
    </div>
  );
}

function UnlinkCell({ name, onUnlink }: { name: string; onUnlink: () => void }) {
  const [confirming, setConfirming] = useState(false);
  if (confirming) {
    return <ConfirmUnlink name={name} onYes={onUnlink} onNo={() => setConfirming(false)} />;
  }
  return (
    <button type="button" className="button button-deny" onClick={() => setConfirming(true)}>
      Unlink<span className="visually-hidden"> {name}</span>
    </button>
  );
}

function IdentityRow({ identity, onDefault, onUnlink }: RowProps) {
  const name = `${kindLabel(identity.kind)} ${identity.display}`;
  return (
    <tr>
      <th scope="row">{kindLabel(identity.kind)}</th>
      <td>{identity.display}</td>
      <td>
        <input
          type="radio"
          name="default-identity"
          checked={identity.isDefaultNotify}
          aria-label={`Use ${name} as the default for notifications`}
          onChange={() => onDefault(identity.id)}
        />
      </td>
      <td>
        <UnlinkCell name={name} onUnlink={() => onUnlink(identity.id)} />
      </td>
    </tr>
  );
}

function TableHead() {
  return (
    <thead>
      <tr>
        <th scope="col">Channel</th>
        <th scope="col">Account</th>
        <th scope="col">Default for notifications</th>
        <th scope="col">Actions</th>
      </tr>
    </thead>
  );
}

interface TableProps extends Omit<RowProps, 'identity'> {
  items: ChannelIdentity[];
}

function IdentitiesTable({ items, onDefault, onUnlink }: TableProps) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();
  const visible = trimmed
    ? items.filter((identity) =>
        `${kindLabel(identity.kind)} ${identity.display}`.toLowerCase().includes(trimmed),
      )
    : items;
  return (
    <>
      {items.length >= CHANNEL_SEARCH_THRESHOLD && (
        <SettingsFilterBar
          searchLabel="Search linked channels"
          searchPlaceholder="Search by channel or account…"
          query={query}
          onQueryChange={setQuery}
          summary={trimmed ? `Showing ${visible.length} of ${items.length} channels` : undefined}
        />
      )}
      {visible.length === 0 ? (
        <p className="settings-empty">No linked channels match your search.</p>
      ) : (
        <div className="settings-table-scroll">
          <table className="settings-table">
            <caption className="visually-hidden">Linked channels</caption>
            <TableHead />
            <tbody>
              {visible.map((identity) => (
                <IdentityRow
                  key={identity.id}
                  identity={identity}
                  onDefault={onDefault}
                  onUnlink={onUnlink}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Listing({ identities }: { identities: Identities }) {
  const { items, makeDefault, unlink } = identities;
  if (items === null) return <p className="settings-help">Loading…</p>;
  if (items.length === 0) return <EmptyState />;
  return <IdentitiesTable items={items} onDefault={makeDefault} onUnlink={unlink} />;
}

export function IdentitiesSection({ identities }: { identities: Identities }) {
  return (
    <section
      id="linked-channels"
      className="settings-section settings-wide-block"
      aria-labelledby="identities-heading"
    >
      <h3 id="identities-heading">Linked channels</h3>
      <Listing identities={identities} />
      <p role="status" className="settings-status">
        {identities.status}
      </p>
    </section>
  );
}

import { useState, type ReactNode } from 'react';
import { SettingsSection } from '../settings/SettingsPage';
import { SettingsTabs } from '../settings/SettingsTabs';
import type { AdminApi, ListStatus } from './adminApi';
import { PeopleList, PendingEmpty } from './PeopleList';
import { usePeople, type Load } from './usePeople';

/** Props of PendingSignups. */
export interface PendingSignupsProps {
  api: AdminApi;
  onUnauthorized: () => void;
  /** Called when the API answers 403. */
  onForbidden: () => void;
}

function pendingLabel(pending: Load): string {
  return pending.phase === 'ready' ? `Pending (${pending.users.length})` : 'Pending';
}

type People = ReturnType<typeof usePeople>;

const TAB_IDS: ListStatus[] = ['pending', 'rejected'];

function peoplePanels(p: People): Record<ListStatus, ReactNode> {
  const shared = { busy: p.busy, decide: p.decide };
  const rejectedEmpty = <p>No rejected sign-ups.</p>;
  return {
    pending: (
      <PeopleList
        list="pending"
        title="Pending"
        state={p.pending}
        empty={<PendingEmpty />}
        {...shared}
      />
    ),
    rejected: (
      <PeopleList
        list="rejected"
        title="Rejected"
        state={p.rejected}
        empty={rejectedEmpty}
        {...shared}
      />
    ),
  };
}

/**
 * People section: Pending (Approve/Reject) and Rejected (Approve) tabs.
 * @param props - the admin client and the error callbacks.
 * @returns the section.
 */
export function PendingSignups({ api, onUnauthorized, onForbidden }: PendingSignupsProps) {
  const p = usePeople(api, onUnauthorized, onForbidden);
  const [tab, setTab] = useState<ListStatus>('pending');
  const labels = { pending: pendingLabel(p.pending), rejected: 'Rejected' };
  const tabs = TAB_IDS.map((id) => ({ id, label: labels[id] }));
  return (
    <SettingsSection title="People" headingId="people-section" sectionRef={p.root}>
      <p className="settings-help">Admins are set in the server configuration</p>
      <p role="status">{p.announce}</p>
      {p.problem && <p role="alert">{p.problem}</p>}
      <SettingsTabs tabs={tabs} active={tab} onSelect={setTab} panels={peoplePanels(p)} />
    </SettingsSection>
  );
}

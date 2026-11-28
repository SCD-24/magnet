import { useState, type ReactNode } from 'react';
import { SettingsTabs } from '../settings/SettingsTabs';
import { settingsHref } from '../settings/useSettingsRoute';
import type { AdminApi, ListStatus } from './adminApi';
import { PeopleList, PendingEmpty } from './PeopleList';
import { usePeople, type Load, type Problem } from './usePeople';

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

/** The alert text for a decision problem; the account limit links to the License page. */
function problemContent(problem: Problem): ReactNode {
  if (!('cap' in problem)) return problem.text;
  return (
    <>
      This server is at its limit of {problem.cap} accounts. See the{' '}
      <a href={settingsHref('license')}>License page</a>.
    </>
  );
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
    <section ref={p.root} aria-label="Sign-up requests" className="settings-view-section">
      <p role="status" className="visually-hidden">
        {p.announce}
      </p>
      {p.problem && <p role="alert">{problemContent(p.problem)}</p>}
      <SettingsTabs tabs={tabs} active={tab} onSelect={setTab} panels={peoplePanels(p)} />
    </section>
  );
}

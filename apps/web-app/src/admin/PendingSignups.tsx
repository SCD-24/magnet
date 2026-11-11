import type { AdminApi } from './adminApi';
import { PeopleLists } from './PeopleList';
import { usePeople } from './usePeople';

/** Props of PendingSignups. */
export interface PendingSignupsProps {
  api: AdminApi;
  onUnauthorized: () => void;
  /** Called when the API answers 403. */
  onForbidden: () => void;
}

/**
 * People section: pending sign-ups (Approve/Reject) and rejected ones (Approve).
 * @param props - the admin client and the error callbacks.
 * @returns the section.
 */
export function PendingSignups({ api, onUnauthorized, onForbidden }: PendingSignupsProps) {
  const p = usePeople(api, onUnauthorized, onForbidden);
  return (
    <section ref={p.root} className="system-card" aria-labelledby="people-section">
      <h2 id="people-section" className="system-card-title">
        People
      </h2>
      <p>Admins are set in the server configuration</p>
      <p role="status">{p.announce}</p>
      {p.problem && <p role="alert">{p.problem}</p>}
      <PeopleLists {...p} />
    </section>
  );
}

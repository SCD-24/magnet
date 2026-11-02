import { useId, useRef, useState } from 'react';
import type { ApprovedPackage } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';
import { InlineError } from '../states/InlineError';
import { SkeletonRows } from '../states/Skeleton';
import { PackageOffer } from './PackageOffer';
import { usePackages, type PackagesControl } from './usePackages';

/** Skeleton rows shown while the packages load. */
const SKELETON_ROWS = 2;
const REMOVE_HELP =
  'Removing a package only stops future reinstall offers. It does not uninstall it.';
const EMPTY_TEXT = 'No approved packages yet. Agents ask before installing anything.';
const SHARED_TEXT = 'This computer is shared by all your agents.';

/** Props of ApprovedPackages. */
export interface ApprovedPackagesProps {
  api: ComputerApi;
  agentId: string;
  /** True while the Computer tab is showing; the packages load the first time it is. */
  active: boolean;
  onUnauthorized: () => void;
}

interface ListProps {
  approved: ApprovedPackage[];
  busy: boolean;
  onRemove: (name: string) => void;
}

function ApprovedList({ approved, busy, onRemove }: ListProps) {
  if (approved.length === 0) return <p className="settings-help">{EMPTY_TEXT}</p>;
  return (
    <ul className="package-list">
      {approved.map(({ name }) => (
        <li key={name} className="package-row">
          <span className="package-name">{name}</span>
          <button
            type="button"
            className="button button-sm"
            aria-label={`Remove ${name}`}
            disabled={busy}
            onClick={() => onRemove(name)}
          >
            Remove
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Removes a package, then announces it and moves focus to the heading (its row is gone). */
function useRemove(control: PackagesControl) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [notice, setNotice] = useState('');
  const remove = (name: string): void => {
    setNotice('');
    void control.forget(name).then((ok) => {
      if (!ok) return;
      setNotice(`Removed ${name}.`);
      headingRef.current?.focus();
    });
  };
  return { headingRef, notice, remove };
}

function OfferBlock({ control }: { control: PackagesControl }) {
  const offer = control.packages?.offer;
  if (!offer) return null;
  return (
    <PackageOffer
      offer={offer}
      busy={control.busy}
      error={control.actionError}
      onAnswer={(answer) => void control.answer(offer.id, answer)}
    />
  );
}

function Body({ control, notice, remove }: { control: PackagesControl } & RemoveParts) {
  const { packages, busy, actionError } = control;
  if (!packages) return null;
  return (
    <>
      {packages.shared && <p className="settings-help">{SHARED_TEXT}</p>}
      <OfferBlock control={control} />
      <p className="settings-help">{REMOVE_HELP}</p>
      <ApprovedList approved={packages.approved} busy={busy} onRemove={remove} />
      <p className="settings-help computer-notice" role="status">
        {notice}
      </p>
      {actionError && !packages.offer && (
        <p className="settings-help computer-ended" role="alert">
          {actionError}
        </p>
      )}
    </>
  );
}

type RemoveParts = Pick<ReturnType<typeof useRemove>, 'notice' | 'remove'>;

/**
 * The Computer tab's packages: a pending reinstall offer (if any) and the approved list with a
 * Remove per package, which only stops future offers.
 * @param props - api, agent, tab activity and sign-out callback.
 * @returns the packages block.
 */
export function ApprovedPackages({ api, agentId, active, onUnauthorized }: ApprovedPackagesProps) {
  const headingId = useId();
  const control = usePackages({ api, agentId, enabled: active, onUnauthorized });
  const { headingRef, notice, remove } = useRemove(control);
  return (
    <section className="computer-packages" aria-labelledby={headingId}>
      <h4 id={headingId} ref={headingRef} tabIndex={-1}>
        Approved packages
      </h4>
      {control.phase === 'loading' && (
        <SkeletonRows count={SKELETON_ROWS} label="Loading packages…" />
      )}
      {control.phase === 'error' && (
        <InlineError message="Couldn't load the packages." onRetry={control.refetch} />
      )}
      <Body control={control} notice={notice} remove={remove} />
    </section>
  );
}

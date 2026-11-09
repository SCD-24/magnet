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
  'Removing a package only stops it being reinstalled. It does not uninstall it. ' +
  'Apps installed from a downloaded file are reinstalled from that file; if the file is deleted or changed, the reinstall is reported as failed.';
const AUTO_LABEL = 'Reinstall approved packages automatically after a reset';
const AUTO_HELP =
  'Turn this off to be asked first after a reset. Approved packages are only reinstalled after a reset, never uninstalled.';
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
      {approved.map(({ name, source }) => (
        <li key={name} className="package-row">
          <span className="package-name">{name}</span>
          {source === 'local' && <span className="settings-help">local file</span>}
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

/** Notice after the switch changed, by the value now stored. */
function autoNotice(autoReinstall: boolean): string {
  return autoReinstall
    ? 'Approved packages will reinstall automatically after a reset.'
    : 'Approved packages will not reinstall automatically.';
}

/**
 * Removes a package or flips the switch, then announces it. A removal also moves focus to the
 * heading (its row is gone).
 */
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
  const toggle = (autoReinstall: boolean): void => {
    setNotice('');
    void control.setAutoReinstall(autoReinstall).then((ok) => {
      if (ok) setNotice(autoNotice(autoReinstall));
    });
  };
  return { headingRef, notice, remove, toggle };
}

function AutoSwitch(props: { checked: boolean; busy: boolean; onToggle: (next: boolean) => void }) {
  const id = useId();
  return (
    <div className="package-auto">
      <input
        id={id}
        type="checkbox"
        checked={props.checked}
        disabled={props.busy}
        aria-describedby={`${id}-help`}
        onChange={(event) => props.onToggle(event.target.checked)}
      />{' '}
      <label htmlFor={id}>{AUTO_LABEL}</label>
      <p id={`${id}-help`} className="settings-help">
        {AUTO_HELP}
      </p>
    </div>
  );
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

function Body({ control, notice, remove, toggle }: { control: PackagesControl } & RemoveParts) {
  const { packages, busy, actionError } = control;
  if (!packages) return null;
  return (
    <>
      {packages.shared && <p className="settings-help">{SHARED_TEXT}</p>}
      <OfferBlock control={control} />
      <AutoSwitch checked={packages.autoReinstall} busy={busy} onToggle={toggle} />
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

type RemoveParts = Pick<ReturnType<typeof useRemove>, 'notice' | 'remove' | 'toggle'>;

/**
 * The Computer tab's packages: a pending reinstall offer (if any) and the approved list with a
 * Remove per package, which only stops future offers.
 * @param props - api, agent, tab activity and sign-out callback.
 * @returns the packages block.
 */
export function ApprovedPackages({ api, agentId, active, onUnauthorized }: ApprovedPackagesProps) {
  const headingId = useId();
  const control = usePackages({ api, agentId, enabled: active, onUnauthorized });
  const { headingRef, notice, remove, toggle } = useRemove(control);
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
      <Body control={control} notice={notice} remove={remove} toggle={toggle} />
    </section>
  );
}

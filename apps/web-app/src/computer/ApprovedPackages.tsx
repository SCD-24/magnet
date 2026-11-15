import { useId, useRef, useState } from 'react';
import type { ApprovedPackage } from '@magnet/api-contract';
import { SkeletonRows } from '../states/Skeleton';
import { PackageOffer } from './PackageOffer';
import { usePackages, type PackagesControl, type PackagesTarget } from './usePackages';

/** Skeleton rows shown while the packages load. */
const SKELETON_ROWS = 2;
const REMOVE_HELP =
  'Removing a package only stops it being reinstalled. It does not uninstall it. ' +
  'Apps installed from a downloaded file are reinstalled from that file; if the file is deleted or changed, the reinstall is reported as failed.';
const AUTO_LABEL =
  'Reinstall approved packages automatically after the system disk is reset or updated';
const AUTO_HELP =
  "Turn this off to be asked first. Approved packages are reinstalled only after the system disk is reset or the computer's image is updated, not after a restart. They are never uninstalled.";
const EMPTY_TEXT = 'No approved packages yet. Agents ask before installing anything.';
const SHARED_TEXT = 'This computer is shared by all your agents.';
const LOAD_FAILED = "Couldn't load the packages.";

/**
 * Props of ApprovedPackages: one agent's computer (`api` and `agentId`) or the shared one (the
 * shared api, no `agentId`).
 */
export type ApprovedPackagesProps = PackagesTarget & {
  /** True while the packages are showing; they load the first time it is. */
  active: boolean;
  onUnauthorized: () => void;
  /** Level of the 'Approved packages' heading; h4 inside the Computer tab. */
  headingLevel?: 'h2' | 'h4';
};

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
          {source === 'local' && <span className="package-tag">local file</span>}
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
    ? 'Approved packages will reinstall automatically after the system disk is reset or updated.'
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

/**
 * The pending (or running, or finished) reinstall offer of the packages control, if any.
 * @param props - the packages control.
 * @returns the offer block, or null without an offer.
 */
export function OfferBlock({ control }: { control: PackagesControl }) {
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

/** Says the packages did not load, with a Try again that reads them again. */
function LoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="inline-error" role="alert">
      <p className="inline-error-text">{LOAD_FAILED}</p>
      <button type="button" className="button" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/**
 * The Computer tab's packages: a pending reinstall offer (if any) and the approved list with a
 * Remove per package, which only stops future offers. It reads and writes whichever computer the
 * props name: an agent's or the shared one.
 * @param props - api (and agent, for an agent's computer), activity, sign-out callback, heading level.
 * @returns the packages block.
 */
export function ApprovedPackages(props: ApprovedPackagesProps) {
  const headingId = useId();
  const control = usePackages({ ...props, enabled: props.active });
  const { headingRef, notice, remove, toggle } = useRemove(control);
  const Heading = props.headingLevel ?? 'h4';
  return (
    <section className="computer-packages" aria-labelledby={headingId}>
      <Heading id={headingId} ref={headingRef} tabIndex={-1}>
        Approved packages
      </Heading>
      {control.phase === 'loading' && (
        <SkeletonRows count={SKELETON_ROWS} label="Loading packages…" />
      )}
      {control.phase === 'error' && <LoadError onRetry={control.refetch} />}
      <Body control={control} notice={notice} remove={remove} toggle={toggle} />
    </section>
  );
}

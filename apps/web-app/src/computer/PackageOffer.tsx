import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AnswerPackageOffer, ComputerPackageOffer } from '@magnet/api-contract';

const OFFER_QUESTION =
  "Your computer's system disk was reset or updated. Reinstall approved packages?";

/** Props of PackageOffer. */
export interface PackageOfferProps {
  offer: ComputerPackageOffer;
  /** True while an answer is in flight: the buttons are disabled. */
  busy: boolean;
  /** Why the last answer failed, announced as an alert; null otherwise. */
  error: string | null;
  onAnswer: (answer: AnswerPackageOffer) => void;
}

/** What the user picked per offered package. */
interface Choice {
  /** Packages ticked for reinstall. */
  selected: ReadonlySet<string>;
  /** Packages marked to drop from the approved list. */
  forgotten: ReadonlySet<string>;
}

function toggled(set: ReadonlySet<string>, name: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  return next;
}

/**
 * The answer for a choice: removed packages are forgotten and never reinstalled.
 * @param packages - the offered packages, in offer order.
 * @param choice - what the user ticked and removed.
 * @returns the body of the answer.
 */
export function answerFor(packages: string[], choice: Choice): AnswerPackageOffer {
  return {
    reinstall: packages.filter((name) => choice.selected.has(name) && !choice.forgotten.has(name)),
    forget: packages.filter((name) => choice.forgotten.has(name)),
  };
}

interface RowProps {
  name: string;
  choice: Choice;
  disabled: boolean;
  onToggle: (name: string) => void;
  onForget: (name: string) => void;
}

function ForgetToggle({ name, removed, disabled, onForget }: RowProps & { removed: boolean }) {
  return (
    <button
      type="button"
      className="button button-sm"
      aria-label={removed ? `Keep ${name} approved` : `Remove ${name} from approved`}
      disabled={disabled}
      onClick={() => onForget(name)}
    >
      {removed ? 'Keep' : 'Remove from approved'}
    </button>
  );
}

function OfferRow(props: RowProps) {
  const { name, choice, disabled, onToggle } = props;
  const removed = choice.forgotten.has(name);
  return (
    <li className="package-row">
      <label className="package-name">
        <input
          type="checkbox"
          checked={choice.selected.has(name) && !removed}
          disabled={disabled || removed}
          onChange={() => onToggle(name)}
        />
        <span>{name}</span>
        {removed && <span className="settings-help"> (will be removed from approved)</span>}
      </label>
      <ForgetToggle {...props} removed={removed} />
    </li>
  );
}

function OfferButtons({ busy, onAnswer }: Pick<PackageOfferProps, 'busy' | 'onAnswer'>) {
  return (
    <div className="computer-actions">
      <button type="submit" className="button button-sm button-primary" disabled={busy}>
        Reinstall selected
      </button>
      <button
        type="button"
        className="button button-sm"
        disabled={busy}
        onClick={() => onAnswer({ reinstall: [], forget: [] })}
      >
        Not now
      </button>
    </div>
  );
}

/** The ticked and removed packages of one offer, all ticked at first. */
function useChoice(packages: string[]) {
  const [choice, setChoice] = useState<Choice>(() => ({
    selected: new Set(packages),
    forgotten: new Set<string>(),
  }));
  const onToggle = (name: string): void =>
    setChoice((c) => ({ ...c, selected: toggled(c.selected, name) }));
  const onForget = (name: string): void =>
    setChoice((c) => ({ ...c, forgotten: toggled(c.forgotten, name) }));
  return { choice, onToggle, onForget };
}

function PendingOffer({ offer, busy, onAnswer }: PackageOfferProps) {
  const { choice, onToggle, onForget } = useChoice(offer.packages);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    onAnswer(answerFor(offer.packages, choice));
  };
  const row = { choice, disabled: busy, onToggle, onForget };
  return (
    <form className="package-offer-form" onSubmit={submit}>
      <fieldset className="placement-group">
        <legend className="placement-legend">{OFFER_QUESTION}</legend>
        <ul className="package-list">
          {offer.packages.map((name) => (
            <OfferRow key={name} name={name} {...row} />
          ))}
        </ul>
      </fieldset>
      <OfferButtons busy={busy} onAnswer={onAnswer} />
    </form>
  );
}

function installingText(offer: ComputerPackageOffer): string {
  const done = offer.installed.length + offer.failed.length;
  return `Reinstalling packages… ${String(done)} of ${String(offer.packages.length)} finished.`;
}

function DoneResult({ offer }: { offer: ComputerPackageOffer }) {
  return (
    <>
      <p className="settings-help">Reinstall finished.</p>
      {offer.installed.length > 0 && (
        <ul className="package-list" aria-label="Installed packages">
          {offer.installed.map((name) => (
            <li key={name}>{`${name}: installed`}</li>
          ))}
        </ul>
      )}
      {offer.failed.length > 0 && (
        <ul className="package-list" aria-label="Packages that failed to install">
          {offer.failed.map((failure) => (
            <li key={failure.package}>{`${failure.package}: failed (${failure.reason})`}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Moves focus to the status line when the offer stops being pending, if focus was lost. */
function useFocusOnSettle(status: ComputerPackageOffer['status']) {
  const statusRef = useRef<HTMLDivElement>(null);
  const before = useRef(status);
  useEffect(() => {
    const was = before.current;
    before.current = status;
    if (was !== 'pending' || status === 'pending') return;
    const active = document.activeElement;
    if (!active || active === document.body) statusRef.current?.focus();
  }, [status]);
  return statusRef;
}

/**
 * A reinstall offer after the computer's system disk was reset or updated: while pending, a
 * checkbox per package (all ticked), a 'Remove from approved' toggle per package and
 * 'Reinstall selected' / 'Not now';
 * then the progress, and finally what was installed and what failed with why.
 * @param props - the offer, busy flag, last error and the answer callback.
 * @returns the offer block.
 */
export function PackageOffer(props: PackageOfferProps) {
  const { offer, error } = props;
  const statusRef = useFocusOnSettle(offer.status);
  return (
    <div className="package-offer">
      {offer.status === 'pending' && <PendingOffer key={offer.id} {...props} />}
      <div ref={statusRef} tabIndex={-1} className="package-offer-status" aria-live="polite">
        {offer.status === 'installing' && <p className="settings-help">{installingText(offer)}</p>}
        {offer.status === 'done' && <DoneResult offer={offer} />}
      </div>
      {error && (
        <p className="settings-help computer-ended" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

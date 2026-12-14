import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type { ChipIcon, ChipTone } from './secretWhereCopy';
import { WhereIcon } from './WhereChip';

/** Props of KeyRow. */
export interface KeyRowProps {
  /** `li` inside a list of rows (providers); `div` for a row of its own. */
  as?: 'li' | 'div';
  /** Extra classes, e.g. `provider-anthropic` (sets the dot colour). */
  className?: string;
  /** The row heading text. */
  name: string;
  /** Ref to the heading: focus goes there after a key is saved or removed. */
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** The status line: a RowStatus. */
  status: ReactNode;
  /** Buttons and links on the right. */
  actions: ReactNode;
  /** In-place panel under the line (entry, errors, notes). Nothing is rendered without it. */
  detail?: ReactNode;
  /** Id of the detail area, the target of the opener's aria-controls. */
  detailId?: string;
}

/**
 * One line per credential: name and status on the left, actions on the right, and an in-place
 * detail area under them.
 * @param props - the parts of the row.
 * @returns the row.
 */
export function KeyRow(props: KeyRowProps) {
  const Tag = props.as ?? 'div';
  const solo = Tag === 'div' ? ' account-row-solo' : '';
  return (
    <Tag className={`account-row key-controls${solo} ${props.className ?? ''}`.trimEnd()}>
      <div className="account-row-main">
        <h4 ref={props.headingRef} className="account-row-name" tabIndex={-1}>
          {props.name}
        </h4>
        <p className="account-row-status">{props.status}</p>
      </div>
      <div className="account-row-actions">{props.actions}</div>
      {props.detail && (
        <div className="account-row-detail" id={props.detailId}>
          {props.detail}
        </div>
      )}
    </Tag>
  );
}

/** Props of RowStatus. */
export interface RowStatusProps {
  tone: ChipTone;
  icon: ChipIcon;
  /** The status word, in its own element: "Connected", "Not connected", "On", "Off". */
  text: string;
  /** More facts after the word, separated by a dot. */
  parts?: string[];
  /** The key hint (last characters), shown last in the mono face. */
  hint?: string | null;
}

const TONE_CLASS: Partial<Record<ChipTone, string>> = {
  positive: 'provider-connected',
  warning: 'provider-warning',
};

/**
 * Icon plus words, never colour alone.
 * @param props - tone, icon, the status word, further parts and the key hint.
 * @returns the status content.
 */
export function RowStatus({ tone, icon, text, parts = [], hint }: RowStatusProps) {
  const facts = hint ? [...parts, hint] : parts;
  return (
    <>
      <span className={TONE_CLASS[tone]}>
        <WhereIcon icon={icon} tone={tone} />
        {text}
      </span>
      {facts.map((fact, index) => (
        <Fragment key={fact}>
          <span aria-hidden="true">·</span>
          <span className={hint && index === facts.length - 1 ? 'provider-hint' : undefined}>
            {fact}
          </span>
        </Fragment>
      ))}
    </>
  );
}

type FocusTarget = 'opener' | 'heading';

/** Open or closed state of one in-place key entry, and where focus goes when it closes. */
export function useKeyEntry() {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const restore = useRef<FocusTarget | null>(null);
  useEffect(() => {
    if (open || !restore.current) return;
    const target = restore.current === 'opener' ? opener.current : heading.current;
    restore.current = null;
    target?.focus();
  }, [open]);
  const close = (to: FocusTarget): void => {
    restore.current = to;
    setOpen(false);
  };
  return {
    open,
    opener,
    heading,
    show: () => setOpen(true),
    /** Cancel or Escape: back to the opener. */
    cancel: () => close('opener'),
    /** After the server accepted the key: close and move focus to the row heading. */
    done: () => close('heading'),
    /** After a removal: the opener is gone or changed, so focus goes to the row heading. */
    focusHeading: () => heading.current?.focus(),
  };
}

/** The key entry state of a row. */
export type KeyEntryState = ReturnType<typeof useKeyEntry>;

/** Props of KeyOpener. */
export interface KeyOpenerProps {
  entry: KeyEntryState;
  /** "Add key" or "Replace key". */
  label: string;
  /** What the key is for; read after the label by screen readers. */
  subject: string;
  /** Id of the row's detail area. */
  detailId: string;
  primary?: boolean;
}

/**
 * The button that opens the key entry; it keeps its place while the entry is open.
 * @param props - the entry state, wording and the detail id it controls.
 * @returns the button.
 */
export function KeyOpener({ entry, label, subject, detailId, primary }: KeyOpenerProps) {
  return (
    <button
      ref={entry.opener}
      type="button"
      className={primary ? 'button button-primary' : 'button'}
      aria-expanded={entry.open}
      aria-controls={entry.open ? detailId : undefined}
      onClick={entry.show}
    >
      {label}
      <span className="visually-hidden"> for {subject}</span>
    </button>
  );
}

/** Props of KeyEntry. */
export interface KeyEntryProps {
  /** Input id, e.g. `anthropic-key`. */
  id: string;
  /** Visible label of the input. */
  label: string;
  /** The server's complaint about the last save, shown under the field. */
  error?: string;
  /** A save is running. */
  busy: boolean;
  /** Saves the key; true means the server accepted it. */
  onSave: (value: string) => Promise<boolean>;
  /** Called after a save the server accepted. */
  onDone: () => void;
  /** Called on Cancel and Escape. */
  onCancel: () => void;
}

/** The typed key, the submit rule and the Escape rule of one entry. */
function useEntryForm(props: KeyEntryProps) {
  const { busy, onSave, onDone, onCancel } = props;
  const [value, setValue] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || value === '') return;
    if (await onSave(value)) onDone();
    else input.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    // Handled here: the enclosing view must not also close on this Escape.
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };
  return { value, setValue, input, submit, onKeyDown };
}

type EntryForm = ReturnType<typeof useEntryForm>;

function EntryField({ spec, form }: { spec: KeyEntryProps; form: EntryForm }) {
  const { id, label, error } = spec;
  return (
    <label className="field" htmlFor={id}>
      {label}
      <input
        ref={form.input}
        id={id}
        type="password"
        value={form.value}
        autoComplete="off"
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => form.setValue(event.target.value)}
      />
    </label>
  );
}

/** Save is never natively disabled while busy, so a focused Save keeps its focus. */
function EntryButtons({ spec, form }: { spec: KeyEntryProps; form: EntryForm }) {
  return (
    <>
      <button
        type="submit"
        className="button button-primary"
        disabled={spec.busy ? undefined : form.value === ''}
        aria-disabled={spec.busy || undefined}
      >
        Save key
      </button>
      <button type="button" className="button" onClick={spec.onCancel}>
        Cancel
      </button>
    </>
  );
}

/**
 * The in-place key input with Save key and Cancel. The typed key stays until the server accepts it
 * and is never rendered as text; unmounting discards it. Escape closes only the entry.
 * @param props - wording, state and callbacks.
 * @returns the form and, when there is one, the error.
 */
export function KeyEntry(props: KeyEntryProps) {
  const form = useEntryForm(props);
  return (
    <>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape from the controls inside bubbles to the form */}
      <form
        className="account-key-form"
        onSubmit={(event) => void form.submit(event)}
        onKeyDown={form.onKeyDown}
      >
        <EntryField spec={props} form={form} />
        <EntryButtons spec={props} form={form} />
      </form>
      {props.error && (
        <p id={`${props.id}-error`} className="field-error" role="alert">
          {props.error}
        </p>
      )}
    </>
  );
}

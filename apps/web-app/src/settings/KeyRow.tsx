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

export interface KeyRowProps {
  as?: 'li' | 'div';
  className?: string;
  name: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  status: ReactNode;
  actions: ReactNode;
  detail?: ReactNode;
  detailId?: string;
}

export function KeyRow(props: KeyRowProps) {
  const Tag = props.as ?? 'div';
  const solo = Tag === 'div' ? ' account-row-solo' : '';
  return (
    <Tag className={`account-row key-controls${solo} ${props.className ?? ''}`.trimEnd()}>
      <div className="account-row-main">
        <h4 ref={props.headingRef} className="account-row-name" tabIndex={-1}>
          <span className="account-row-dot" aria-hidden="true" />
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

export interface RowStatusProps {
  tone: ChipTone;
  icon: ChipIcon;
  text: string;
  parts?: string[];
  hint?: string | null;
}

const TONE_CLASS: Partial<Record<ChipTone, string>> = {
  positive: 'provider-connected',
  warning: 'provider-warning',
};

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
    cancel: () => close('opener'),
    done: () => close('heading'),
    focusHeading: () => heading.current?.focus(),
  };
}

export type KeyEntryState = ReturnType<typeof useKeyEntry>;

export interface KeyOpenerProps {
  entry: KeyEntryState;
  label: string;
  subject: string;
  detailId: string;
}

export function KeyOpener({ entry, label, subject, detailId }: KeyOpenerProps) {
  return (
    <button
      ref={entry.opener}
      type="button"
      className="button"
      aria-expanded={entry.open}
      aria-controls={entry.open ? detailId : undefined}
      onClick={entry.show}
    >
      {label}
      <span className="visually-hidden"> for {subject}</span>
    </button>
  );
}

export interface KeyEntryProps {
  id: string;
  label: string;
  error?: string;
  busy: boolean;
  onSave: (value: string) => Promise<boolean>;
  onDone: () => void;
  onCancel: () => void;
}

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

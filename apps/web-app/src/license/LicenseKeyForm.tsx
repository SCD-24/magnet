import { useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { ApiError, isUnauthorized } from '../api';
import type { License } from '../apiTypes';
import type { LicenseApi } from './licenseApi';
import { KEY_VARIABLE, keyErrorText } from './licenseModel';

/** Props of LicenseKeyForm. */
export interface LicenseKeyFormProps {
  api: LicenseApi;
  /** A key was saved; the server's new license. */
  onSaved: (license: License | null) => void;
  /** The server rejected the token. */
  onUnauthorized?: (() => void) | undefined;
}

/** The key as the server wants it: no whitespace. Pasted text may wrap; the server does this too. */
function compact(value: string): string {
  return value.replace(/\s+/g, '');
}

/** Saves `key`; resolves to the error sentence, or null when it was saved or the token expired. */
async function trySave(props: LicenseKeyFormProps, key: string): Promise<string | null> {
  try {
    props.onSaved(await props.api.saveKey(key));
    return null;
  } catch (err) {
    if (!isUnauthorized(err)) return keyErrorText(err instanceof ApiError ? err.reason : '', err);
    props.onUnauthorized?.();
    return null;
  }
}

/** The form's state and its submit handler. */
function useKeyForm(props: LicenseKeyFormProps, field: RefObject<HTMLTextAreaElement | null>) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const key = compact(value);
    setSaving(key !== '');
    const message = key === '' ? keyErrorText('key_empty') : await trySave(props, key);
    setSaving(false);
    setError(message);
    if (message === null) setValue('');
    else field.current?.focus();
  };
  return { value, setValue, error, saving, submit };
}

/** A key is not prose: no spell check, no capitals, no autofill or history. */
const NO_ASSIST = {
  spellCheck: false,
  autoComplete: 'off',
  autoCapitalize: 'none',
  autoCorrect: 'off',
} as const;

/** What the paste field needs from the form. */
interface FieldProps {
  id: string;
  value: string;
  error: string | null;
  saving: boolean;
  onChange: (value: string) => void;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
}

/** The label, the textarea, its help line and its error line. */
function KeyField({ id, value, error, saving, onChange, fieldRef }: FieldProps) {
  const [helpId, errorId] = [`${id}-help`, `${id}-error`];
  return (
    <>
      <label htmlFor={id} className="license-key-label">
        Paste license key
      </label>
      <textarea
        id={id}
        ref={fieldRef}
        className="license-key-field"
        rows={4}
        value={value}
        {...NO_ASSIST}
        readOnly={saving}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${helpId} ${errorId}` : helpId}
        onChange={(event) => onChange(event.target.value)}
      />
      <FieldNotes helpId={helpId} errorId={errorId} error={error} />
    </>
  );
}

/** The help line under the field, and the error line, which is an alert and empty until needed. */
function FieldNotes(props: { helpId: string; errorId: string; error: string | null }) {
  return (
    <>
      <p id={props.helpId} className="settings-help">
        Paste the key from the license server. To get a lease, the key and this server&apos;s
        instance ID are sent to the license server, which also sees this server&apos;s IP address. A
        lease is renewed every 24 hours.
      </p>
      <p id={props.errorId} role="alert" className="license-key-error">
        {props.error}
      </p>
    </>
  );
}

/**
 * The paste field for the license key: a textarea, a Save button and the error under the field.
 * It never shows the stored key (the server never returns it), it clears the field after a save,
 * and it has no name so a password manager does not offer to keep it. The error is a sentence,
 * linked to the field, so colour carries no meaning.
 * @param props - the client and the handlers.
 * @returns the form.
 */
export function LicenseKeyForm(props: LicenseKeyFormProps) {
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const { value, setValue, error, saving, submit } = useKeyForm(props, fieldRef);
  const id = useId();
  return (
    <form className="license-key-form" onSubmit={(event) => void submit(event)} noValidate>
      <KeyField {...{ id: `${id}-key`, value, error, saving, fieldRef }} onChange={setValue} />
      <p>
        <button
          type="submit"
          className="button button-primary"
          aria-disabled={saving ? true : undefined}
          aria-busy={saving ? true : undefined}
        >
          Save key
        </button>
      </p>
      <p className="settings-help">
        Or set <code>{KEY_VARIABLE}</code> in this server&apos;s deploy settings. If both are set,
        the deploy setting is used.
      </p>
    </form>
  );
}

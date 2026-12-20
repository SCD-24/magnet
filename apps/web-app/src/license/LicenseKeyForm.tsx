import { useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { ApiError, isUnauthorized } from '../api';
import type { License } from '../apiTypes';
import type { LicenseApi } from './licenseApi';
import { KEY_VARIABLE, keyErrorText } from './licenseModel';

export interface LicenseKeyFormProps {
  api: LicenseApi;
  onSaved: (license: License | null) => void;
  onUnauthorized?: (() => void) | undefined;
}

function compact(value: string): string {
  return value.replace(/\s+/g, '');
}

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

const NO_ASSIST = {
  spellCheck: false,
  autoComplete: 'off',
  autoCapitalize: 'none',
  autoCorrect: 'off',
} as const;

interface FieldProps {
  id: string;
  value: string;
  error: string | null;
  saving: boolean;
  onChange: (value: string) => void;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
}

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

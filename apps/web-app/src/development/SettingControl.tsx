import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import {
  REGISTRY_HOSTS_MAX,
  registryHost,
  type DevSettingSpec,
  type DevSettingValue,
} from '@magnet/api-contract/dev-settings';

const GUIDANCE_LINE = 'The agent is told this. Magnet cannot check it.';
const HOST_ERROR = 'Enter a host name such as registry.example.org.';
const HOST_DUPLICATE = 'That host is already in the list.';
const HOSTS_FULL = `The list holds at most ${REGISTRY_HOSTS_MAX} hosts.`;

/** Props of SettingControl. */
export interface SettingControlProps {
  /** The catalogue entry: the control is built from it alone. */
  spec: DevSettingSpec;
  /** The value in effect. */
  value: DevSettingValue;
  /** Where the value came from; anything but 'default' shows "changed" and Reset. */
  source: string;
  /** Sets the value. */
  onSet: (value: DevSettingValue) => void;
  /** Clears the value, so the default applies again. */
  onClear: () => void;
}

type KindProps = Pick<SettingControlProps, 'spec' | 'value' | 'onSet' | 'onClear'> & {
  /** Id of the element holding the help text. */
  helpId: string;
};

/** A value as the page words it. */
export function formatSettingValue(value: DevSettingValue): string {
  if (value === null) return 'not set';
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.join(', ');
  return String(value);
}

function SwitchControl({ spec, value, onSet, helpId }: KindProps) {
  return (
    <label className="gate-check">
      <input
        type="checkbox"
        checked={value === true}
        aria-describedby={helpId}
        onChange={(event) => onSet(event.target.checked)}
      />
      {spec.label}
    </label>
  );
}

/** True when the text is a whole number inside the spec's limits. */
function inLimits(spec: DevSettingSpec, text: string): boolean {
  const count = Number(text);
  if (text.trim() === '' || !Number.isInteger(count)) return false;
  return (
    (spec.min === undefined || count >= spec.min) && (spec.max === undefined || count <= spec.max)
  );
}

/** The text of a value as an input holds it. */
function toDraft(value: DevSettingValue): string {
  return value === null ? '' : String(value);
}

/** The draft text of a number input, whether it is rejected, and the commit on blur or Enter. */
function useNumberDraft(spec: DevSettingSpec, value: DevSettingValue, onSet: KindProps['onSet']) {
  const [draft, setDraft] = useState(toDraft(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => setDraft(toDraft(value)), [value]);
  const commit = (): void => {
    if (String(value) === draft) return;
    setInvalid(!inLimits(spec, draft));
    if (inLimits(spec, draft)) onSet(Number(draft));
  };
  return { draft, setDraft, invalid, commit };
}

type NumberDraft = ReturnType<typeof useNumberDraft>;

interface NumberInputProps {
  spec: DevSettingSpec;
  id: string;
  helpId: string;
  disabled: boolean;
  field: NumberDraft;
}

function NumberInput({ spec, id, helpId, disabled, field }: NumberInputProps) {
  const { draft, setDraft, invalid, commit } = field;
  return (
    <input
      type="number"
      id={id}
      min={spec.min}
      max={spec.max}
      step={1}
      inputMode="numeric"
      value={draft}
      disabled={disabled}
      aria-invalid={invalid}
      aria-describedby={invalid ? `${id}-error` : helpId}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => event.key === 'Enter' && commit()}
    />
  );
}

function DefaultToggle({ spec, value, onSet, onClear }: Omit<KindProps, 'helpId'>) {
  return (
    <label className="gate-check">
      <input
        type="checkbox"
        checked={value === null}
        onChange={(event) => (event.target.checked ? onClear() : onSet(spec.min ?? 1))}
      />
      Use the default
    </label>
  );
}

function NumberControl(props: KindProps) {
  const { spec, value, onSet, helpId } = props;
  const id = useId();
  const field = useNumberDraft(spec, value, onSet);
  const useDefault = spec.default === null;
  const disabled = useDefault && value === null;
  return (
    <div className="dev-setting-number">
      <label htmlFor={id}>{spec.label}</label>
      <NumberInput spec={spec} id={id} helpId={helpId} disabled={disabled} field={field} />
      {useDefault && <DefaultToggle {...props} />}
      {field.invalid && (
        <p id={`${id}-error`} role="alert" className="field-error">
          Enter a whole number from {spec.min} to {spec.max}.
        </p>
      )}
    </div>
  );
}

function ChoiceControl({ spec, value, onSet, helpId }: KindProps) {
  const name = useId();
  return (
    <fieldset className="settings-fieldset" aria-describedby={helpId}>
      <legend>{spec.label}</legend>
      {(spec.choices ?? []).map((choice) => (
        <label key={choice} className="gate-check">
          <input
            type="radio"
            name={name}
            checked={value === choice}
            onChange={() => onSet(choice)}
          />
          {String(choice)}
        </label>
      ))}
    </fieldset>
  );
}

function SetControl({ spec, value, onSet, helpId }: KindProps) {
  const chosen = Array.isArray(value) ? value : [];
  const toggle = (choice: string, on: boolean): void =>
    onSet((spec.choices ?? []).map(String).filter((c) => (c === choice ? on : chosen.includes(c))));
  return (
    <fieldset className="settings-fieldset" aria-describedby={helpId}>
      <legend>{spec.label}</legend>
      {(spec.choices ?? []).map((choice) => (
        <label key={choice} className="gate-check">
          <input
            type="checkbox"
            checked={chosen.includes(String(choice))}
            onChange={(event) => toggle(String(choice), event.target.checked)}
          />
          {String(choice)}
        </label>
      ))}
    </fieldset>
  );
}

/** Why the text cannot join the list, or undefined when it can. */
function hostProblem(text: string, hosts: string[]): string | undefined {
  if (hosts.length >= REGISTRY_HOSTS_MAX) return HOSTS_FULL;
  if (hosts.includes(text)) return HOST_DUPLICATE;
  return registryHost.safeParse(text).success ? undefined : HOST_ERROR;
}

/** The draft host, its error, and the add call that checks it. */
function useHostDraft(hosts: string[], onSet: KindProps['onSet']) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const add = (): void => {
    const text = draft.trim().toLowerCase();
    const problem = hostProblem(text, hosts);
    setError(problem);
    if (problem) return;
    setDraft('');
    onSet([...hosts, text]);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    add();
  };
  return { draft, setDraft, error, add, onKeyDown };
}

type HostDraft = ReturnType<typeof useHostDraft>;

function HostList(props: { hosts: string[]; label: string; onSet: KindProps['onSet'] }) {
  const { hosts, label, onSet } = props;
  return (
    <ul className="dev-setting-hosts" aria-label={label}>
      {hosts.map((host) => (
        <li key={host}>
          <span>{host}</span>
          <button
            type="button"
            className="button button-sm"
            aria-label={`Remove ${host}`}
            onClick={() => onSet(hosts.filter((other) => other !== host))}
          >
            Remove
          </button>
        </li>
      ))}
    </ul>
  );
}

function HostAdd({ id, field }: { id: string; field: HostDraft }) {
  const { draft, setDraft, error, add, onKeyDown } = field;
  return (
    <div className="settings-row">
      <label htmlFor={id}>Add a host</label>
      <input
        id={id}
        type="text"
        value={draft}
        aria-invalid={error !== undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <button type="button" className="button" onClick={add}>
        Add
      </button>
    </div>
  );
}

function HostsControl({ spec, value, onSet, helpId }: KindProps) {
  const id = useId();
  const hosts = Array.isArray(value) ? value : [];
  const field = useHostDraft(hosts, onSet);
  return (
    <fieldset className="settings-fieldset" aria-describedby={helpId}>
      <legend>{spec.label}</legend>
      <HostList hosts={hosts} label={spec.label} onSet={onSet} />
      <HostAdd id={id} field={field} />
      {field.error && (
        <p id={`${id}-error`} role="alert" className="field-error">
          {field.error}
        </p>
      )}
    </fieldset>
  );
}

const KINDS = {
  switch: SwitchControl,
  number: NumberControl,
  choice: ChoiceControl,
  set: SetControl,
  hosts: HostsControl,
};

function ChangedLine({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <p className="dev-setting-changed">
      <span className="dev-setting-badge">changed</span>
      <button
        type="button"
        className="button button-sm"
        aria-label={`Reset ${label}`}
        onClick={onClear}
      >
        Reset
      </button>
    </p>
  );
}

/**
 * One development setting: its control, help text, default and, when changed, a Reset. Built from
 * the catalogue entry alone.
 * @param props - the entry, the value, where it came from and the set and clear calls.
 * @returns the control.
 */
export function SettingControl(props: SettingControlProps) {
  const { spec, source, onClear } = props;
  const helpId = useId();
  const Kind = KINDS[spec.kind];
  return (
    <div className="dev-setting">
      <Kind {...props} helpId={helpId} />
      <p id={helpId} className="settings-help">
        {spec.help}
      </p>
      <p className="settings-help">Default: {formatSettingValue(spec.default)}</p>
      {source !== 'default' && <ChangedLine label={spec.label} onClear={onClear} />}
      {spec.enforced === 'guidance' && <p className="settings-help">{GUIDANCE_LINE}</p>}
    </div>
  );
}

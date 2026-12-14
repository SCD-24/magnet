import { useState } from 'react';
import type { SecretScheme } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import { SecretErrorText, SecretValueInput } from '../chat/SecretRequestCard';
import { useSecretValueEntry } from '../chat/secretRequests';
import {
  BASE_SECRET_FIELDS,
  NO_SECRET_FIELDS,
  SCHEME_SECRET_FIELDS,
  alignedValues,
  canAddSecret,
  createSecretBody,
  type SecretEntry,
  type SecretFields,
  type SecretFieldSpec,
} from '../secretsApi';
import { SecretHeaderRows } from './SecretHeaderRows';
import { SecretRoutingFields, routingInvalid } from './SecretRoutingFields';
import type { RowProps } from './SecretsSection';

/** A compile error here means the contract gained a scheme this form does not offer. */
const SCHEME_LABELS: Record<SecretScheme, string> = {
  bearer: 'Bearer token',
  basic: 'Basic sign-in (username and password)',
  header: 'Custom header',
  headers: 'Several headers',
};
const SCHEMES = Object.keys(SCHEME_LABELS) as SecretScheme[];

interface TextFieldProps {
  id: string;
  label: string;
  value: string;
  help?: string;
  onChange: (value: string) => void;
}

function TextField({ id, label, value, help, onChange }: TextFieldProps) {
  return (
    <>
      <label className="field" htmlFor={id}>
        {label}
        <input
          id={id}
          type="text"
          value={value}
          required
          autoComplete="off"
          spellCheck={false}
          aria-describedby={help ? `${id}-help` : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {help && (
        <p id={`${id}-help`} className="settings-help">
          {help}
        </p>
      )}
    </>
  );
}

function SchemeSelect({
  value,
  onChange,
}: {
  value: SecretScheme;
  onChange: (s: SecretScheme) => void;
}) {
  return (
    <label className="field" htmlFor="secret-add-scheme">
      How it is sent
      <select
        id="secret-add-scheme"
        value={value}
        onChange={(event) => onChange(event.target.value as SecretScheme)}
      >
        {SCHEMES.map((scheme) => (
          <option key={scheme} value={scheme}>
            {SCHEME_LABELS[scheme]}
          </option>
        ))}
      </select>
    </label>
  );
}

type SetFields = (change: Partial<SecretFields>) => void;

function FieldsFor({
  specs,
  fields,
  set,
}: {
  specs: SecretFieldSpec[];
  fields: SecretFields;
  set: SetFields;
}) {
  return specs.map(({ key, label, help }) => (
    <TextField
      key={key}
      id={`secret-add-${key}`}
      label={label}
      value={fields[key]}
      help={help}
      onChange={(text) => set({ [key]: text })}
    />
  ));
}

type Entry = ReturnType<typeof useSecretValueEntry>;

interface AddFieldsProps {
  fields: SecretFields;
  set: SetFields;
  agents: Agent[];
  entry: Entry;
}

function AddFields({ fields, set, agents, entry }: AddFieldsProps) {
  return (
    <>
      <FieldsFor specs={BASE_SECRET_FIELDS} fields={fields} set={set} />
      <SchemeSelect value={fields.scheme} onChange={(scheme) => set({ scheme })} />
      <FieldsFor specs={SCHEME_SECRET_FIELDS[fields.scheme]} fields={fields} set={set} />
      {fields.scheme === 'headers' && (
        <SecretHeaderRows
          rows={fields.headers}
          values={alignedValues(fields.headers, entry.values)}
          onChange={(headers, values) => {
            set({ headers });
            entry.setValues(values);
          }}
        />
      )}
      <SecretRoutingFields host={fields.host} agents={agents} value={fields} onChange={set} />
    </>
  );
}

/** What the form sends as the value: the header values for `headers`, else the one value. */
function enteredOf(fields: SecretFields, value: string, values: string[]): SecretEntry {
  return fields.scheme === 'headers' ? alignedValues(fields.headers, values) : value;
}

const ADD_HINT_ID = 'secret-add-hint';
const ADD_HINT = 'Fill in every field to add the secret.';

/** The submit button; while it waits for input, a text hint beside it says so. */
function AddButton({ blocked, incomplete }: { blocked: boolean; incomplete: boolean }) {
  return (
    <div className="settings-actions">
      <button
        type="submit"
        className="button button-primary"
        disabled={blocked}
        aria-describedby={incomplete ? ADD_HINT_ID : undefined}
      >
        Add secret
      </button>
      {incomplete && (
        <p id={ADD_HINT_ID} className="settings-help">
          {ADD_HINT}
        </p>
      )}
    </div>
  );
}

/** The value input (header rows hold their own), its error and the submit button. */
function AddSubmit({ fields, entry }: { fields: SecretFields; entry: Entry }) {
  const several = fields.scheme === 'headers';
  const entered = enteredOf(fields, entry.value, entry.values);
  const incomplete = !entry.busy && !canAddSecret(fields, entered);
  const blocked = entry.busy || incomplete || routingInvalid(fields, fields.host);
  return (
    <>
      {several ? (
        <SecretErrorText id="secret-add-value-error" text={entry.error} />
      ) : (
        <SecretValueInput id="secret-add-value" label="Value" entry={entry} />
      )}
      <AddButton blocked={blocked} incomplete={incomplete} />
    </>
  );
}

/**
 * Adds a secret. The other fields stay on a failure so they can be corrected; the values do not
 * (see useSecretValueEntry).
 * @param props - the secrets client and the section's control.
 * @returns the form.
 */
export function SecretAddForm({ secrets, control }: Omit<RowProps, 'row'>) {
  const [fields, setFields] = useState(NO_SECRET_FIELDS);
  const send = (value: string, values: string[]) => {
    const body = createSecretBody(fields, enteredOf(fields, value, values));
    return control.run(() => secrets.create(body), 'Secret added.');
  };
  const entry = useSecretValueEntry(send, () => setFields(NO_SECRET_FIELDS));
  const set: SetFields = (change) => setFields((held) => ({ ...held, ...change }));
  return (
    <form className="secret-add-form" onSubmit={(event) => void entry.submit(event)}>
      <h4>Add a secret</h4>
      <AddFields fields={fields} set={set} agents={control.agents} entry={entry} />
      <AddSubmit fields={fields} entry={entry} />
    </form>
  );
}

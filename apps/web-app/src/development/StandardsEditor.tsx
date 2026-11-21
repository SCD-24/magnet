import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  DEV_STANDARDS,
  DevStandardsDoc,
  STANDARDS_DOC_MAX_BYTES,
  STANDARD_GROUPS,
  STANDARD_NOTES_MAX,
  STANDARD_TEXT_MAX,
  type DevStandardSpec,
  type StandardGroup,
  type StandardValue,
} from '@magnet/api-contract/dev-standards';
import { ApiError, isUnauthorized } from '../api';

const LOAD_FAILED = 'The standards could not be read.';
const SAVE_FAILED = 'That was not saved. Try again.';
const NOT_SET = 'Not set';
const NOTES_LABEL = 'Notes';
const NOTES_HELP = 'Anything else agents should know about this group.';
const SAVE_LABEL = 'Save standards';
const SWITCH_VALUES = { unset: '', on: 'on', off: 'off' } as const;

/** Props of StandardsEditor. */
export interface StandardsEditorProps {
  /** Reads the document; a rejection shows the read error. */
  load: () => Promise<DevStandardsDoc>;
  /** Stores the whole document and answers what the server holds. */
  save: (doc: DevStandardsDoc) => Promise<DevStandardsDoc>;
  /** The accessible name of the form. */
  title: string;
  /** Said while nothing is set. */
  emptyHint: string;
}

type Group = Record<string, StandardValue>;

/** The document in catalogue order with nothing unset and no empty group. */
function normalize(doc: DevStandardsDoc): DevStandardsDoc {
  const out: Partial<Record<StandardGroup, Group>> = {};
  for (const { id } of STANDARD_GROUPS) {
    const group: Group = {};
    for (const key of [...Object.keys(DEV_STANDARDS[id]), 'notes']) {
      const value = doc[id]?.[key];
      if (value !== undefined) group[key] = value;
    }
    if (Object.keys(group).length > 0) out[id] = group;
  }
  return out;
}

/** A copy of the document with one key set, or unset when the value is undefined. */
function withValue(
  doc: DevStandardsDoc,
  group: StandardGroup,
  key: string,
  value: StandardValue | undefined,
): DevStandardsDoc {
  const next: Group = { ...doc[group] };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return normalize({ ...doc, [group]: next });
}

/** The `group.key` paths the catalogue rejects in a document. */
function invalidPaths(doc: DevStandardsDoc): Set<string> {
  const result = DevStandardsDoc.safeParse(doc);
  if (result.success) return new Set();
  return new Set(result.error.issues.map((issue) => issue.path.join('.')));
}

/** The text a failed call shows: the server's own message when it sent one. */
function messageOf(error: unknown): string {
  if (!(error instanceof ApiError)) return SAVE_FAILED;
  const body = error.body as { message?: unknown } | null;
  return typeof body?.message === 'string' ? body.message : error.reason || SAVE_FAILED;
}

/**
 * Wraps a standards call so that an expired session reaches the callback; the failure still rejects.
 * @param call - the call.
 * @param onUnauthorized - runs when the session has expired.
 * @returns the wrapped call.
 */
export function withExpiry<A extends unknown[], R>(
  call: (...args: A) => Promise<R>,
  onUnauthorized: () => void,
): (...args: A) => Promise<R> {
  return (...args) =>
    call(...args).catch((error: unknown) => {
      if (isUnauthorized(error)) onUnauthorized();
      throw error;
    });
}

interface FieldProps {
  id: string;
  spec: DevStandardSpec;
  value: StandardValue | undefined;
  invalid: boolean;
  describedBy: string;
  onChange: (value: StandardValue | undefined) => void;
}

function NumberField({ id, spec, value, invalid, describedBy, onChange }: FieldProps) {
  const change = (event: ChangeEvent<HTMLInputElement>): void =>
    onChange(event.target.value === '' ? undefined : Number(event.target.value));
  return (
    <input
      id={id}
      type="number"
      className="input"
      min={spec.min}
      max={spec.max}
      step={1}
      placeholder={NOT_SET}
      value={value === undefined ? '' : String(value)}
      aria-invalid={invalid}
      aria-describedby={describedBy}
      onChange={change}
    />
  );
}

function TextField({ id, value, invalid, describedBy, onChange }: FieldProps) {
  const text = typeof value === 'string' ? value : '';
  return (
    <>
      <input
        id={id}
        type="text"
        className="input"
        placeholder={NOT_SET}
        value={text}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
      />
      <span className="settings-help">{`${text.length}/${STANDARD_TEXT_MAX}`}</span>
    </>
  );
}

function SwitchField({ id, value, describedBy, onChange }: FieldProps) {
  const current =
    value === undefined ? SWITCH_VALUES.unset : value ? SWITCH_VALUES.on : SWITCH_VALUES.off;
  const change = (event: ChangeEvent<HTMLSelectElement>): void =>
    onChange(event.target.value === '' ? undefined : event.target.value === SWITCH_VALUES.on);
  return (
    <select
      id={id}
      className="input"
      value={current}
      aria-describedby={describedBy}
      onChange={change}
    >
      <option value={SWITCH_VALUES.unset}>{NOT_SET}</option>
      <option value={SWITCH_VALUES.on}>On</option>
      <option value={SWITCH_VALUES.off}>Off</option>
    </select>
  );
}

const FIELDS = { number: NumberField, text: TextField, switch: SwitchField };

function Key(props: Omit<FieldProps, 'id' | 'describedBy'>) {
  const id = useId();
  const Field = FIELDS[props.spec.kind];
  return (
    <div className="dev-setting dev-standard-key">
      <label htmlFor={id}>{props.spec.label}</label>
      <div className="dev-setting-number">
        <Field {...props} id={id} describedBy={`${id}-help`} />
      </div>
      <p id={`${id}-help`} className="settings-help">
        {props.spec.help}
      </p>
    </div>
  );
}

interface GroupProps {
  group: (typeof STANDARD_GROUPS)[number];
  doc: DevStandardsDoc;
  invalid: Set<string>;
  onChange: (group: StandardGroup, key: string, value: StandardValue | undefined) => void;
}

function Notes({ group, doc, invalid, onChange }: GroupProps) {
  const id = useId();
  const text = String(doc[group.id]?.notes ?? '');
  return (
    <div className="dev-setting dev-standard-key">
      <label htmlFor={id}>{NOTES_LABEL}</label>
      <textarea
        id={id}
        className="input"
        rows={3}
        placeholder={NOT_SET}
        value={text}
        aria-invalid={invalid.has(`${group.id}.notes`)}
        aria-describedby={`${id}-help`}
        onChange={(event) =>
          onChange(group.id, 'notes', event.target.value === '' ? undefined : event.target.value)
        }
      />
      <p id={`${id}-help`} className="settings-help">
        {`${NOTES_HELP} ${text.length}/${STANDARD_NOTES_MAX}`}
      </p>
    </div>
  );
}

function GroupBody(props: GroupProps) {
  const { group, doc, invalid, onChange } = props;
  return (
    <>
      {Object.entries(DEV_STANDARDS[group.id]).map(([key, spec]) => (
        <Key
          key={key}
          spec={spec}
          value={doc[group.id]?.[key]}
          invalid={invalid.has(`${group.id}.${key}`)}
          onChange={(value) => onChange(group.id, key, value)}
        />
      ))}
      <Notes {...props} />
    </>
  );
}

function GroupPart(props: GroupProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="dev-standard-group" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>
        <button
          type="button"
          className="button button-sm"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={() => setOpen((value) => !value)}
        >
          {props.group.label}
        </button>
      </h3>
      <div id={`${id}-body`} hidden={!open}>
        <GroupBody {...props} />
      </div>
    </section>
  );
}

/** Reads the document once and keeps the saved copy beside the edited one. */
function useStandards(load: StandardsEditorProps['load']) {
  const [doc, setDoc] = useState<DevStandardsDoc | undefined>(undefined);
  const [saved, setSaved] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const loader = useRef(load);
  useEffect(() => {
    let live = true;
    loader
      .current()
      .then((loaded) => {
        if (!live) return;
        const clean = normalize(loaded);
        setDoc(clean);
        setSaved(JSON.stringify(clean));
      })
      .catch(() => live && setLoadFailed(true));
    return () => {
      live = false;
    };
  }, []);
  return { doc, setDoc, saved, setSaved, loadFailed };
}

/**
 * The standards form, built only from the catalogue: one collapsible part per group, a control per
 * key with a not-set state, and one notes field per group. One Save stores the whole document; an
 * unset key is left out of it. The edits stay when a save fails.
 * @param props - the read call, the save call, the form name and the hint for an empty document.
 * @returns the form.
 */
export function StandardsEditor(props: StandardsEditorProps) {
  const state = useStandards(props.load);
  if (state.loadFailed)
    return (
      <p role="alert" className="field-error">
        {LOAD_FAILED}
      </p>
    );
  if (state.doc === undefined) return <p role="status">Loading the standards…</p>;
  return <StandardsForm {...props} doc={state.doc} state={state} />;
}

type Standards = ReturnType<typeof useStandards>;

interface StandardsFormProps extends StandardsEditorProps {
  doc: DevStandardsDoc;
  state: Standards;
}

/** The edit and submit handlers of the loaded form, and the text of a failed save. */
function useFormActions({ doc, state, save }: StandardsFormProps) {
  const [problem, setProblem] = useState('');
  const edit = (group: StandardGroup, key: string, value: StandardValue | undefined): void => {
    setProblem('');
    state.setDoc(withValue(doc, group, key, value));
  };
  const submit = async (): Promise<void> => {
    setProblem('');
    try {
      const stored = normalize(await save(doc));
      state.setDoc(stored);
      state.setSaved(JSON.stringify(stored));
    } catch (error) {
      setProblem(messageOf(error));
    }
  };
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void submit();
  };
  return { problem, edit, onSubmit };
}

function Problems({ invalid, problem }: { invalid: Set<string>; problem: string }) {
  return (
    <>
      {invalid.size > 0 && (
        <p role="status" className="field-error">
          {`Not valid: ${[...invalid][0] || `the document is over ${STANDARDS_DOC_MAX_BYTES} bytes`}.`}
        </p>
      )}
      {problem !== '' && (
        <p role="alert" className="field-error">
          {problem}
        </p>
      )}
    </>
  );
}

function StandardsForm(props: StandardsFormProps) {
  const { doc, state, title, emptyHint } = props;
  const { problem, edit, onSubmit } = useFormActions(props);
  const invalid = invalidPaths(doc);
  return (
    <form aria-label={title} className="dev-standards" onSubmit={onSubmit}>
      {Object.keys(doc).length === 0 && <p className="settings-help">{emptyHint}</p>}
      {STANDARD_GROUPS.map((group) => (
        <GroupPart key={group.id} group={group} doc={doc} invalid={invalid} onChange={edit} />
      ))}
      <Problems invalid={invalid} problem={problem} />
      <button
        type="submit"
        className="button button-primary"
        disabled={JSON.stringify(doc) === state.saved || invalid.size > 0}
      >
        {SAVE_LABEL}
      </button>
    </form>
  );
}

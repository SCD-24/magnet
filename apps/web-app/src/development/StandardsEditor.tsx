import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  DEV_STANDARDS,
  STANDARDS_DOC_MAX_BYTES,
  STANDARD_GROUPS,
  STANDARD_NOTES_MAX,
  STANDARD_TEXT_MAX,
  type DevStandardSpec,
  type DevStandardsDoc,
  type StandardGroup,
  type StandardValue,
} from '@magnet/api-contract/dev-standards';
import { isUnauthorized } from '../api';
import { SettingsFilterBar } from '../settings/SettingsFilterBar';
import {
  groupMatchesQuery,
  invalidPaths,
  messageOf,
  normalize,
  withExpiry,
  withValue,
} from './standardsModel';

export { withExpiry };

const LOAD_FAILED = 'The standards could not be read.';
const NOT_SET = 'Not set';
const NOTES_LABEL = 'Notes';
const NOTES_HELP = 'Anything else agents should know about this group.';
const SAVE_LABEL = 'Save standards';
const SWITCH_VALUES = { unset: '', on: 'on', off: 'off' } as const;

export interface StandardsEditorProps {
  load: () => Promise<DevStandardsDoc>;
  save: (doc: DevStandardsDoc) => Promise<DevStandardsDoc>;
  title: string;
  emptyHint: string;
  onUnauthorized?: () => void;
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

interface GroupPartProps extends GroupProps {
  open: boolean;
  onToggle: () => void;
}

function GroupPart(props: GroupPartProps) {
  const id = useId();
  const setCount = Object.keys(props.doc[props.group.id] ?? {}).length;
  return (
    <section className="dev-standard-group" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>
        <button
          type="button"
          className="button button-sm"
          aria-expanded={props.open}
          aria-controls={`${id}-body`}
          onClick={props.onToggle}
        >
          {props.group.label}
          {setCount > 0 && (
            <span className="settings-filter-count" aria-hidden="true">
              {setCount}
            </span>
          )}
        </button>
      </h3>
      <div id={`${id}-body`} hidden={!props.open}>
        <GroupBody {...props} />
      </div>
    </section>
  );
}

function useStandards(load: StandardsEditorProps['load'], onUnauthorized?: () => void) {
  const [doc, setDoc] = useState<DevStandardsDoc | undefined>(undefined);
  const [saved, setSaved] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const loader = useRef(load);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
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
      .catch((error: unknown) => {
        if (!live) return;
        if (isUnauthorized(error)) return unauthorized.current?.();
        setLoadFailed(true);
      });
    return () => {
      live = false;
    };
  }, []);
  return { doc, setDoc, saved, setSaved, loadFailed };
}

export function StandardsEditor(props: StandardsEditorProps) {
  const state = useStandards(props.load, props.onUnauthorized);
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

function useFormActions({ doc, state, save }: StandardsFormProps) {
  const [problem, setProblem] = useState('');
  const [savedNote, setSavedNote] = useState('');
  const edit = (group: StandardGroup, key: string, value: StandardValue | undefined): void => {
    setProblem('');
    setSavedNote('');
    state.setDoc(withValue(doc, group, key, value));
  };
  const submit = async (): Promise<void> => {
    setProblem('');
    setSavedNote('');
    try {
      const stored = normalize(await save(doc));
      state.setDoc(stored);
      state.setSaved(JSON.stringify(stored));
      setSavedNote('Standards saved.');
    } catch (error) {
      setProblem(messageOf(error));
    }
  };
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void submit();
  };
  return { problem, savedNote, edit, onSubmit };
}

function Problems({
  invalid,
  problem,
  savedNote,
}: {
  invalid: Set<string>;
  problem: string;
  savedNote: string;
}) {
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
      {savedNote !== '' && (
        <p role="status" className="settings-status">
          {savedNote}
        </p>
      )}
    </>
  );
}

function StandardsForm(props: StandardsFormProps) {
  const { doc, state, title, emptyHint } = props;
  const { problem, savedNote, edit, onSubmit } = useFormActions(props);
  const [openMap, setOpenMap] = useState<Partial<Record<StandardGroup, boolean>>>({});
  const [query, setQuery] = useState('');
  const invalid = invalidPaths(doc);
  const trimmed = query.trim().toLowerCase();
  const allOpen = STANDARD_GROUPS.every((g) => Boolean(openMap[g.id]));
  const toggleAll = (): void => {
    const next: Partial<Record<StandardGroup, boolean>> = {};
    for (const g of STANDARD_GROUPS) next[g.id] = !allOpen;
    setOpenMap(next);
  };
  return (
    <form aria-label={title} className="dev-standards" onSubmit={onSubmit}>
      {Object.keys(doc).length === 0 && <p className="settings-help">{emptyHint}</p>}
      <SettingsFilterBar
        searchLabel="Search standards"
        searchPlaceholder="Search standards by name or group…"
        query={query}
        onQueryChange={setQuery}
        extra={
          <button type="button" className="button button-sm" onClick={toggleAll}>
            {allOpen ? 'Collapse all' : 'Expand all'}
          </button>
        }
      />
      {STANDARD_GROUPS.map((group) => {
        const matches = groupMatchesQuery(group, trimmed);
        const open = trimmed ? matches : Boolean(openMap[group.id]);
        return (
          <GroupPart
            key={group.id}
            group={group}
            doc={doc}
            invalid={invalid}
            open={open}
            onToggle={() => setOpenMap((cur) => ({ ...cur, [group.id]: !cur[group.id] }))}
            onChange={edit}
          />
        );
      })}
      <Problems invalid={invalid} problem={problem} savedNote={savedNote} />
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

import { AGENT_DELEGATES_MAX_TARGETS, type AgentDelegatesResponse } from '@magnet/api-contract';
import { useId, useState } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import { formatHandle } from '../chat/handle';
import { ProfileConflictError } from '../agentsApi';
import { SectionDisclosure, useDisclosure } from './SectionDisclosure';
import { SearchField } from './SearchField';
import { useLoad } from './useLoad';

/** One agent that can be picked as a delegation target. */
export interface DelegateOption {
  id: string;
  handle: string;
}

/** Props of {@link DelegatePicker}. */
export interface DelegatePickerProps {
  /** Prefix of the element ids, unique per picker on the page. */
  idPrefix: string;
  options: readonly DelegateOption[];
  selected: readonly string[];
  disabled?: boolean;
  onChange: (ids: string[]) => void;
}

/** Props of DelegatesSection. */
export interface DelegatesSectionProps {
  api: Pick<Api, 'getAgentDelegates' | 'putAgentDelegates'>;
  agent: Pick<Agent, 'id' | 'version'>;
  /** The user's agents; the active ones other than `agent` can be picked. */
  agents: readonly Agent[];
  onUnauthorized: () => void;
}

const SAVE_FAILED = 'Could not save the delegation targets. Try again.';
const CONFLICT = 'This agent was changed elsewhere. Reload to see its current targets.';
const LOAD_FAILED = 'Could not load the delegation targets.';
const HELP = `Pick up to ${String(AGENT_DELEGATES_MAX_TARGETS)} agents this agent may hand tasks to.`;

/**
 * The agents that can be picked: the user's active agents other than `selfId`, plus any current
 * target that is no longer active, so it can still be removed.
 * @param agents - the user's agents.
 * @param selfId - the agent whose targets are edited; never offered.
 * @param targets - the targets already saved, with their handles.
 * @returns the options, in the order of `agents` and then the leftover targets.
 */
export function delegateOptions(
  agents: readonly Agent[],
  selfId: string | null,
  targets: readonly { agent_id: string; handle: string }[] = [],
): DelegateOption[] {
  const active = agents.filter((a) => a.status === 'active' && a.id !== selfId);
  const options = active.map((a) => ({ id: a.id, handle: a.handle }));
  const known = new Set(options.map((o) => o.id));
  const rest = targets.filter((t) => !known.has(t.agent_id) && t.agent_id !== selfId);
  return [...options, ...rest.map((t) => ({ id: t.agent_id, handle: t.handle }))];
}

function toggled(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
}

/** Agents above this count get a search field; fewer fit on screen without one. */
const SEARCH_FROM = 6;

function Option(props: {
  option: DelegateOption;
  checked: boolean;
  locked: boolean;
  toggle: () => void;
}) {
  const { option, checked, locked, toggle } = props;
  const handle = formatHandle(option.handle);
  return (
    <label className="delegates-option" title={handle}>
      <input type="checkbox" checked={checked} disabled={locked && !checked} onChange={toggle} />
      <span className="delegates-option-name">{handle}</span>
    </label>
  );
}

/** Options with the ones selected when the list was first shown moved to the top. */
function selectedFirst(options: readonly DelegateOption[], selected: readonly string[]) {
  const first = options.filter((o) => selected.includes(o.id));
  return [...first, ...options.filter((o) => !selected.includes(o.id))];
}

function PickerStatus({ noMatch, full }: { noMatch: string | null; full: boolean }) {
  const max = String(AGENT_DELEGATES_MAX_TARGETS);
  return (
    <>
      {noMatch !== null && (
        <p className="settings-help" role="status">
          {'No agents match "' + noMatch + '".'}
        </p>
      )}
      {full && (
        <p className="settings-help" role="status">
          {'Limit of ' + max + ' reached. Untick one to add another.'}
        </p>
      )}
    </>
  );
}

function PickerHelp(p: { id: string; count: number; selected: number }) {
  const max = String(AGENT_DELEGATES_MAX_TARGETS);
  return (
    <p id={p.id} className="settings-help delegates-help">
      <span>{p.count === 0 ? 'You have no other active agents to delegate to.' : HELP}</span>
      {p.count > 0 && <span className="delegates-count">{String(p.selected) + ' of ' + max}</span>}
    </p>
  );
}

function PickerList(p: {
  shown: DelegateOption[];
  selected: readonly string[];
  full: boolean;
  onChange: (ids: string[]) => void;
}) {
  return (
    <div className="delegates-list">
      {p.shown.map((option) => (
        <Option
          key={option.id}
          option={option}
          checked={p.selected.includes(option.id)}
          locked={p.full}
          toggle={() => p.onChange(toggled(p.selected, option.id))}
        />
      ))}
    </div>
  );
}

/** The rows to show: selected ones first as the list opened, narrowed by the search text. */
function usePickerRows(options: readonly DelegateOption[], selected: readonly string[]) {
  const [ordered] = useState(() => selectedFirst(options, selected));
  const [query, setQuery] = useState('');
  const known = new Set(ordered.map((o) => o.id));
  const rows = [...ordered, ...options.filter((o) => !known.has(o.id))];
  const needle = query.trim().toLowerCase();
  const shown = needle ? rows.filter((o) => o.handle.toLowerCase().includes(needle)) : rows;
  return { query, setQuery, needle, shown };
}

/**
 * Labelled checkbox group to choose delegation targets; at most 8 can be checked. One agent per
 * row, the selected ones first as the list opens, a search field above 6 agents.
 * @param props - the options, the checked ids and the change handler.
 * @returns the fieldset.
 */
export function DelegatePicker(props: DelegatePickerProps) {
  const { idPrefix, options, selected, disabled = false, onChange } = props;
  const full = selected.length >= AGENT_DELEGATES_MAX_TARGETS;
  const helpId = idPrefix + '-help';
  const { query, setQuery, needle, shown } = usePickerRows(options, selected);
  return (
    <fieldset className="delegates-picker" aria-describedby={helpId} disabled={disabled}>
      <legend>Can delegate to</legend>
      <PickerHelp id={helpId} count={options.length} selected={selected.length} />
      {options.length > SEARCH_FROM && (
        <SearchField
          id={idPrefix + '-search'}
          className="delegates-search"
          noun="agents"
          value={query}
          onChange={setQuery}
        />
      )}
      <PickerList shown={shown} selected={selected} full={full} onChange={onChange} />
      <PickerStatus noMatch={needle && shown.length === 0 ? query.trim() : null} full={full} />
    </fieldset>
  );
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

interface SaveState {
  saving: boolean;
  error: string;
  conflict: boolean;
  status: string;
}

const IDLE: SaveState = { saving: false, error: '', conflict: false, status: '' };

interface Editor extends SaveState {
  draft: string[];
  dirty: boolean;
  setDraft: (ids: string[]) => void;
  reset: () => void;
  save: () => void;
}

function failedState(error: unknown, onUnauthorized: () => void): SaveState {
  if (isUnauthorized(error)) onUnauthorized();
  const conflict = error instanceof ProfileConflictError;
  return { saving: false, error: conflict ? CONFLICT : SAVE_FAILED, conflict, status: '' };
}

/** Draft, save and error state of the targets loaded as `loaded`. */
function useEditor(props: DelegatesSectionProps, loaded: AgentDelegatesResponse): Editor {
  const { api, agent, onUnauthorized } = props;
  const [saved, setSaved] = useState(loaded);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [state, setState] = useState(IDLE);
  const savedIds = saved.can_delegate_to.map((t) => t.agent_id);
  const ids = draft ?? savedIds;
  const onSaved = (next: AgentDelegatesResponse): void => {
    setSaved(next);
    setDraft(null);
    setState({ ...IDLE, status: 'Saved' });
  };
  const save = (): void => {
    setState({ ...IDLE, saving: true });
    api.putAgentDelegates(agent.id, ids, saved.version).then(onSaved, (error: unknown) => {
      setState(failedState(error, onUnauthorized));
    });
  };
  const edit = (next: string[]): void => {
    setDraft(next);
    setState(IDLE);
  };
  const reset = (): void => edit(savedIds);
  return { draft: ids, dirty: !sameSet(ids, savedIds), setDraft: edit, reset, save, ...state };
}

interface FormProps {
  section: DelegatesSectionProps;
  loaded: AgentDelegatesResponse;
  reload: () => void;
}

function Notices({ editor, reload }: { editor: Editor; reload: () => void }) {
  return (
    <>
      {editor.error && (
        <p className="field-error" role="alert">
          {editor.error}
        </p>
      )}
      {editor.conflict && (
        <button type="button" className="button" onClick={reload}>
          Reload
        </button>
      )}
    </>
  );
}

function SaveButtons({ editor, reset }: { editor: Editor; reset: () => void }) {
  return (
    <>
      <span className="delegates-unsaved">Unsaved changes</span>
      <button type="button" className="button button-sm" onClick={reset} disabled={editor.saving}>
        Reset
      </button>
      <button type="submit" className="button button-sm button-primary" disabled={editor.saving}>
        Save delegation targets
      </button>
    </>
  );
}

function SaveRow({ editor, reset }: { editor: Editor; reset: () => void }) {
  return (
    <div className="delegates-footer" data-dirty={editor.dirty || editor.saving}>
      {(editor.dirty || editor.saving) && <SaveButtons editor={editor} reset={reset} />}
      <p role="status" className="settings-status">
        {editor.status}
      </p>
    </div>
  );
}

/** Names shown next to the count while the section is closed. */
const SUMMARY_NAMES = 2;

/** The state in a few words: how many targets, and which. */
function summaryOf(options: readonly DelegateOption[], ids: readonly string[]) {
  const max = String(AGENT_DELEGATES_MAX_TARGETS);
  if (options.length === 0) return { summary: 'No other agents', detail: '' };
  if (ids.length === 0) return { summary: 'None of ' + max + ' chosen', detail: '' };
  const names = options.filter((o) => ids.includes(o.id)).map((o) => formatHandle(o.handle));
  const more = names.length > SUMMARY_NAMES ? ' +' + String(names.length - SUMMARY_NAMES) : '';
  return {
    summary: String(ids.length) + ' of ' + max + ' agents',
    detail: names.slice(0, SUMMARY_NAMES).join(', ') + more,
  };
}

function FormBody({
  editor,
  options,
  reload,
}: {
  editor: Editor;
  options: DelegateOption[];
  reload: () => void;
}) {
  return (
    <>
      <DelegatePicker
        idPrefix="delegates"
        options={options}
        selected={editor.draft}
        disabled={editor.saving}
        onChange={editor.setDraft}
      />
      <Notices editor={editor} reload={reload} />
      <SaveRow editor={editor} reset={editor.reset} />
    </>
  );
}

function Form({ section, loaded, reload }: FormProps) {
  const editor = useEditor(section, loaded);
  const disclosure = useDisclosure('delegation');
  const panelId = useId();
  const options = delegateOptions(section.agents, section.agent.id, loaded.can_delegate_to);
  const submit = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    editor.save();
  };
  return (
    <form onSubmit={submit} aria-busy={editor.saving}>
      <SectionDisclosure
        panelId={panelId}
        label="Delegation"
        {...summaryOf(options, editor.draft)}
        open={disclosure.open}
        onToggle={disclosure.toggle}
      >
        <FormBody editor={editor} options={options} reload={reload} />
      </SectionDisclosure>
    </form>
  );
}

function LoadFailed({ retry }: { retry: () => void }) {
  return (
    <div>
      <p className="field-error" role="alert">
        {LOAD_FAILED}
      </p>
      <button type="button" className="button" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

function Body(props: DelegatesSectionProps) {
  const { api, agent, onUnauthorized } = props;
  const key = `${agent.id}|${String(agent.version ?? '')}`;
  const load = useLoad(() => api.getAgentDelegates(agent.id), key, onUnauthorized);
  if (load.failed) return <LoadFailed retry={load.retry} />;
  if (!load.data) {
    return (
      <p role="status" className="settings-status">
        Loading delegation targets…
      </p>
    );
  }
  return (
    <Form
      key={`${key}|${String(load.data.version)}`}
      section={props}
      loaded={load.data}
      reload={load.retry}
    />
  );
}

/**
 * Overview section to choose which of the user's other agents this agent may delegate tasks to.
 * @param props - backend, the agent, the user's agents and the unauthorized handler.
 * @returns the section.
 */
export function DelegatesSection(props: DelegatesSectionProps) {
  return (
    <section className="settings-section overview-section" aria-labelledby="delegates-heading">
      <h3 id="delegates-heading">Delegation</h3>
      <Body {...props} />
    </section>
  );
}

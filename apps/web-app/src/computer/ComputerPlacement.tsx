import { useEffect, useId, useRef, type FormEvent, type RefObject } from 'react';
import type { ComputerStatus, ComputerViewState, OwnComputer } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';
import { InlineError } from '../states/InlineError';
import { SkeletonRows } from '../states/Skeleton';
import { AgentComputerExtras, type PlacementAside } from './AgentComputerExtras';
import { ComputerRootOption, type RootStepUp } from './ComputerRootOption';
import { ComputerSize } from './ComputerSize';
import { OwnComputerNotice, useOwnDelete, type OwnDeleteControl } from './OwnComputerNotice';
import { useComputerRestart, useRestartRefresh, type RestartControl } from './useComputerRestart';
import { useComputerSettings, type ComputerSettingsControl } from './useComputerSettings';
import { sizePending } from './sizeRange';

/** Props of ComputerPlacement. */
export interface ComputerPlacementProps {
  api: ComputerApi;
  agentId: string;
  /** The agent's handle with its leading @, or a stand-in such as "The agent". */
  handle: string;
  /** True while the Computer tab is showing; the settings load the first time it is. */
  active: boolean;
  /** The computer's state when known: decides whether a save waits for the next wake. */
  computerState?: ComputerViewState | undefined;
  /** The Computer tab's polled status; its own_computer drives the leftover notice. */
  status: ComputerStatus | null;
  /** Reads the tab's status again now, as after a placement save or a delete. */
  refreshStatus: () => void;
  /** Called once a restart was accepted, to show the computer as waking. */
  onRestarted?: (() => void) | undefined;
  onUnauthorized: () => void;
  /** What follows the controls once the settings load, by the saved placement. */
  aside?: PlacementAside | undefined;
  /** Turning root on may need a step-up; without it Verify is not offered. */
  root?: RootStepUp | undefined;
}

/** States in which the computer runs or is starting, so a saved change waits for the next wake. */
const RUNNING: ReadonlySet<ComputerViewState> = new Set<ComputerViewState>([
  'agent',
  'user',
  'waking',
]);
const CONFLICT_TEXT = 'These settings changed in another tab. Review and save again.';

interface OptionProps {
  type: 'radio' | 'checkbox';
  /** Radio group name; a checkbox has none. */
  name?: string;
  checked: boolean;
  disabled: boolean;
  label: string;
  help: string;
  onChange: (checked: boolean) => void;
}

function OptionText(props: { labelId: string; helpId: string; label: string; help: string }) {
  return (
    <>
      <span id={props.labelId} className="placement-option-label">
        {props.label}
      </span>
      <span id={props.helpId} className="placement-option-help">
        {props.help}
      </span>
    </>
  );
}

function Option({ type, name, checked, disabled, label, help, onChange }: OptionProps) {
  const helpId = useId();
  const labelId = useId();
  const radio = type === 'radio';
  return (
    <label
      className={radio ? 'placement-option' : 'placement-option placement-files'}
      data-checked={radio ? checked : undefined}
    >
      <input
        type={type}
        name={name}
        checked={checked}
        disabled={disabled}
        aria-labelledby={labelId}
        aria-describedby={helpId}
        onChange={(event) => onChange(event.target.checked)}
      />
      <OptionText labelId={labelId} helpId={helpId} label={label} help={help} />
    </label>
  );
}

interface FieldsProps {
  settings: ComputerSettingsControl;
  handle: string;
  agentId: string;
  root?: RootStepUp | undefined;
}

const SHARED_HELP =
  'Runs on your computer next to your other agents, on its own desktop and browser. Can use Shared files.';
const OWN_HELP =
  'A separate computer for sensitive work. Wakes on its own, so starting can take a little longer.';

function SharedFilesOption({ settings, handle }: Pick<FieldsProps, 'settings' | 'handle'>) {
  return (
    <Option
      type="checkbox"
      checked={settings.draft.shared_enabled}
      disabled={settings.saving}
      label="Can use Shared files"
      help={`Lets ${handle} read and add files in your Shared folder.`}
      onChange={(shared_enabled) => settings.edit({ shared_enabled })}
    />
  );
}

function Fields({ settings, handle, agentId, root }: FieldsProps) {
  const { draft, edit, saving } = settings;
  const radio = { type: 'radio', name: `computer-placement-${agentId}`, disabled: saving } as const;
  return (
    <div className="placement-fields">
      <Option
        {...radio}
        checked={!draft.isolated}
        label="Shared computer"
        help={SHARED_HELP}
        onChange={() => edit({ isolated: false })}
      />
      <Option
        {...radio}
        checked={draft.isolated}
        label="Its own computer"
        help={OWN_HELP}
        onChange={() => edit({ isolated: true })}
      />
      {draft.isolated && <SharedFilesOption settings={settings} handle={handle} />}
      {draft.isolated && <ComputerSize settings={settings} />}
      <ComputerRootOption settings={settings} root={root} />
    </div>
  );
}

function Group(props: FieldsProps) {
  return (
    <fieldset className="placement-group">
      <legend className="placement-legend">
        <span aria-hidden="true">Where it works</span>
        <span className="visually-hidden">{`Where ${props.handle}'s computer runs`}</span>
      </legend>
      <Fields {...props} />
    </fieldset>
  );
}

function SaveActions({ settings }: { settings: ComputerSettingsControl }) {
  const { dirty, saving } = settings;
  if (!dirty) return null;
  return (
    <div className="placement-actions">
      <button
        type="button"
        className="button placement-cancel"
        disabled={saving}
        onClick={settings.cancel}
      >
        Cancel
      </button>
      <button
        type="submit"
        className="button button-primary"
        disabled={saving || settings.invalid}
        aria-busy={saving ? 'true' : undefined}
      >
        {saving ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}

function statusText(
  settings: ComputerSettingsControl,
  handle: string,
  state: ComputerViewState | undefined,
): string {
  if (settings.conflicted) return CONFLICT_TEXT;
  if (!settings.justSaved) return '';
  if (state && RUNNING.has(state)) {
    const size =
      settings.saved && sizePending(settings.saved)
        ? ' The new size applies when it restarts.'
        : '';
    return `Saved. Applies the next time ${handle}'s computer wakes up.${size}`;
  }
  return 'Saved.';
}

/** Polite status line: what a save means for the running computer, or the conflict notice. */
function StatusLine(props: {
  text: string;
  warning: boolean;
  statusRef: RefObject<HTMLParagraphElement | null>;
}) {
  const { text, warning, statusRef } = props;
  return (
    <p
      ref={statusRef}
      tabIndex={-1}
      className="placement-status"
      data-warning={warning}
      role="status"
    >
      {text && (
        <span key={text} className="placement-status-text">
          {text}
        </span>
      )}
    </p>
  );
}

/**
 * Keeps the keyboard in the save area: when a save settles or Cancel hides the buttons and focus
 * fell to the page, it goes to Save if still shown, else to the chosen radio.
 */
function useKeepFocus(
  formRef: RefObject<HTMLFormElement | null>,
  dirty: boolean,
  saving: boolean,
): void {
  const before = useRef({ dirty, saving });
  useEffect(() => {
    const prev = before.current;
    before.current = { dirty, saving };
    if (!((prev.dirty && !dirty) || (prev.saving && !saving))) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const form = formRef.current;
    const target =
      form?.querySelector<HTMLElement>('button[type="submit"]') ??
      form?.querySelector<HTMLElement>('input[type="radio"]:checked');
    target?.focus();
  }, [dirty, saving, formRef]);
}

function SaveError({ settings }: { settings: ComputerSettingsControl }) {
  if (!settings.saveFailed) return null;
  return (
    <InlineError
      className="placement-error"
      message={"Couldn't save. Try again."}
      retrying={settings.saving}
      onRetry={settings.save}
    />
  );
}

function PlacementStatus({ settings, handle, state, owned, restart }: Omit<FormProps, 'agentId'>) {
  const text = settings.conflicted
    ? CONFLICT_TEXT
    : owned.message || restart.message || statusText(settings, handle, state);
  return <StatusLine text={text} warning={settings.conflicted} statusRef={owned.statusRef} />;
}

interface FormProps extends FieldsProps {
  state: ComputerViewState | undefined;
  owned: OwnDeleteControl;
  restart: RestartControl;
}

function PlacementForm({ settings, handle, agentId, root, state, owned, restart }: FormProps) {
  const { dirty, saving } = settings;
  const formRef = useRef<HTMLFormElement>(null);
  useKeepFocus(formRef, dirty, saving);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (dirty && !saving) settings.save();
  };
  return (
    <form
      ref={formRef}
      onSubmit={submit}
      aria-busy={saving ? 'true' : undefined}
      data-dirty={dirty}
      data-testid="placement-form"
    >
      <Group settings={settings} handle={handle} agentId={agentId} root={root} />
      <SaveError settings={settings} />
      <SaveActions settings={settings} />
      <PlacementStatus {...{ settings, handle, state, owned, restart }} />
    </form>
  );
}

function Body(props: FormProps) {
  const { phase, retry } = props.settings;
  if (phase === 'error') {
    return <InlineError message={"Couldn't load computer settings."} onRetry={retry} />;
  }
  if (phase === 'ready') return <PlacementForm {...props} />;
  return (
    <SkeletonRows count={2} label="Loading computer settings…" className="placement-skeleton" />
  );
}

/** The restart control; an accepted restart arms one settings read for when the computer is back. */
function useRestart(props: ComputerPlacementProps, onSettled: () => void) {
  const { api, agentId, computerState, onRestarted, onUnauthorized } = props;
  const accepted = useRestartRefresh(computerState, onSettled, onRestarted);
  return useComputerRestart({ api, agentId, onSettled, onRestarted: accepted, onUnauthorized });
}

/**
 * Where the agent's computer runs, in the Computer tab: the user's shared computer or one of its
 * own, and for its own whether it can use the Shared files. The choice is a draft until Save; the
 * server applies it the next time the computer wakes. Another tab saving first loads its settings
 * as the clean state with a warning line. It loads and fails apart from the live view above it.
 * @param props - api, agent, handle, tab activity, computer state and the sign-out callback.
 * @returns the placement block, or nothing when the agent has no settings.
 */
export function ComputerPlacement(props: ComputerPlacementProps) {
  const { agentId, handle, active, computerState, onUnauthorized } = props;
  const raw = useComputerSettings({ api: props.api, agentId, enabled: active, onUnauthorized });
  const restart = useRestart(props, raw.refresh);
  const { own, owned, settings } = useOwnComputer(props, raw, restart);
  if (settings.phase === 'absent') return null;
  return (
    <div className="computer-placement" data-testid="computer-placement">
      <Body
        settings={settings}
        handle={handle}
        agentId={agentId}
        state={computerState}
        owned={owned}
        restart={restart}
        root={props.root}
      />
      {settings.phase === 'ready' && (
        <AgentComputerExtras settings={settings} restart={restart} aside={props.aside} />
      )}
      <LeftoverOwn settings={settings} own={own} owned={owned} />
    </div>
  );
}

/** The settings control whose edit and save first forget the last delete and restart messages. */
function useForgetting(raw: ComputerSettingsControl, ...forget: (() => void)[]) {
  return {
    ...raw,
    edit: (change: Parameters<typeof raw.edit>[0]) => {
      forget.forEach((f) => f());
      raw.edit(change);
    },
    save: () => {
      forget.forEach((f) => f());
      raw.save();
    },
  };
}

/**
 * The leftover own computer from the tab's status, and its delete. A placement edit or save forgets
 * the delete message; a saved placement reads the tab's status again at once, not after its poll.
 */
function useOwnComputer(
  props: ComputerPlacementProps,
  raw: ComputerSettingsControl,
  restart: RestartControl,
) {
  const { api, agentId, handle, onUnauthorized, refreshStatus: refresh } = props;
  const own = props.status?.own_computer;
  const present = own !== undefined;
  const owned = useOwnDelete({ api, agentId, handle, present, refresh, onUnauthorized });
  const settings = useForgetting(raw, owned.clearMessage, restart.clear);
  useEffect(() => {
    if (raw.justSaved) refresh();
  }, [raw.justSaved, refresh]);
  return { own, owned, settings };
}

/** The leftover notice, only while the saved placement is the shared computer. */
function LeftoverOwn(props: {
  settings: ComputerSettingsControl;
  own: OwnComputer | undefined;
  owned: OwnDeleteControl;
}) {
  const { settings, own, owned } = props;
  if (!own || settings.phase !== 'ready' || settings.saved?.isolated !== false) return null;
  return <OwnComputerNotice own={own} remove={owned.remove} busy={owned.busy} />;
}

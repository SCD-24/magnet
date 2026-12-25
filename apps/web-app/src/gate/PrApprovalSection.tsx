import { useEffect, useId, useState, type Dispatch, type SetStateAction } from 'react';
import type {
  DevUserSettings,
  PrApprovalSettings,
  PutDevUserSettingsBody,
} from '@magnet/api-contract/plan-view';
import { ApiError, isUnauthorized } from '../api';
import type { StepUpState } from '../auth';
import type { GateApi } from '../gateApi';
import { FollowUpGroup, useDevSettings, useFollowUpDraft } from './FollowUpGroup';
import { gateErrorText } from './gateErrors';

export type OpenPrValue = 'ask' | 'auto';

const OPTIONS: { value: OpenPrValue; label: string }[] = [
  { value: 'ask', label: 'Ask me every time' },
  {
    value: 'auto',
    label:
      'Do not ask when the checks and the review passed and the branch on the code host is that commit',
  },
];
const GROUP = 'Opening a pull request';
const READS_HOST =
  'To check a branch, magnet reads it from the code host itself, also with tools you have paused for the agent.';
const MERGE_ASKS =
  'Merging a pull request always asks you. An agent that runs unattended cannot merge.';
const NEVER_SKIPPED =
  'This question is never skipped by "skip all approvals". An agent that runs unattended waits for you instead of asking.';
const STEP_UP = "Confirm it's you to save this.";
const SAVED = 'Saved.';

export function usePrApprovalSettings(
  gate: GateApi | undefined,
  enabled: boolean,
  onUnauthorized?: () => void,
): [PrApprovalSettings | null, Dispatch<SetStateAction<PrApprovalSettings | null>>] {
  const [settings, setSettings] = useState<PrApprovalSettings | null>(null);
  useEffect(() => {
    if (!gate || !enabled) return undefined;
    let current = true;
    setSettings(null);
    gate
      .getPrApproval()
      .then((read) => current && setSettings(read))
      .catch((error: unknown) => {
        if (current && isUnauthorized(error)) onUnauthorized?.();
      });
    return () => {
      current = false;
    };
  }, [gate, enabled, onUnauthorized]);
  return [settings, setSettings];
}

export interface OpenPrChoiceProps {
  name: string;
  value: OpenPrValue;
  onChange: (value: OpenPrValue) => void;
  unset: boolean;
}

function Option(props: OpenPrChoiceProps & { option: (typeof OPTIONS)[number]; id: string }) {
  const { option, id, name, value, onChange } = props;
  const note = props.unset && option.value === 'ask';
  return (
    <div className="gate-check">
      <input
        type="radio"
        id={`${id}-${option.value}`}
        name={name}
        value={option.value}
        checked={value === option.value}
        aria-describedby={note ? `${id}-default` : undefined}
        onChange={() => onChange(option.value)}
      />
      <label htmlFor={`${id}-${option.value}`}>{option.label}</label>
      {note && (
        <span id={`${id}-default`} className="settings-help">
          Default
        </span>
      )}
    </div>
  );
}

export function OpenPrChoice(props: OpenPrChoiceProps) {
  const id = useId();
  return (
    <fieldset className="gate-choice">
      <legend>{GROUP}</legend>
      {OPTIONS.map((option) => (
        <Option key={option.value} {...props} option={option} id={id} />
      ))}
    </fieldset>
  );
}

export interface DialogPrChoice {
  value: OpenPrValue;
  onChange: (value: OpenPrValue) => void;
}

export function useDialogPrChoice(
  gate: GateApi | undefined,
  active: boolean,
  onUnauthorized?: () => void,
) {
  const [value, onChange] = useState<OpenPrValue>('ask');
  const [settings] = usePrApprovalSettings(gate, active, onUnauthorized);
  const ask = settings !== null && settings.open_pr === null ? { value, onChange } : undefined;
  const save = (): Promise<unknown> =>
    ask && gate ? gate.putPrApproval({ open_pr: value }) : Promise.resolve();
  return { ask, save };
}

export function PrQuestion(props: DialogPrChoice) {
  return (
    <>
      <h4 className="gate-agent">One thing is never skipped: pull requests</h4>
      <p className="settings-help">{NEVER_SKIPPED}</p>
      <OpenPrChoice name="skip-all-open-pr" unset {...props} />
    </>
  );
}

export interface PrApprovalSectionProps {
  gate: GateApi;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
}

interface Saved {
  approval: PrApprovalSettings;
  dev: DevUserSettings | undefined;
}

function putBoth(
  gate: GateApi,
  open: OpenPrValue,
  devBody: PutDevUserSettingsBody | undefined,
): Promise<Saved> {
  return gate.putPrApproval({ open_pr: open }).then(async (approval) => ({
    approval,
    dev: devBody ? await gate.putDevSettings(devBody) : undefined,
  }));
}

function useSave(props: PrApprovalSectionProps, onSaved: (saved: Saved) => void) {
  const [note, setNote] = useState('');
  const [needsStepUp, setNeedsStepUp] = useState(false);
  const save = (open: OpenPrValue, devBody: PutDevUserSettingsBody | undefined): void => {
    putBoth(props.gate, open, devBody)
      .then((saved) => {
        setNeedsStepUp(false);
        setNote(SAVED);
        onSaved(saved);
      })
      .catch((error: unknown) => {
        if (isUnauthorized(error)) return props.onUnauthorized();
        const stepUp = error instanceof ApiError && error.code === 'step_up_required';
        setNeedsStepUp(stepUp);
        setNote(stepUp ? STEP_UP : gateErrorText(error));
      });
  };
  const verify = (): void => {
    void props.stepUp({ approvalId: '', threadId: '', returnTo: 'settings' });
  };
  return { note, needsStepUp, save, verify };
}

function SaveButton(props: {
  needsStepUp: boolean;
  disabled: boolean;
  save: () => void;
  verify: () => void;
}) {
  const { needsStepUp, disabled, save, verify } = props;
  return (
    <div className="settings-actions">
      <button
        type="button"
        className="button button-primary"
        disabled={disabled}
        onClick={needsStepUp ? verify : save}
      >
        {needsStepUp ? 'Verify and save' : 'Save'}
      </button>
    </div>
  );
}

function SaveRow(props: {
  note: string;
  needsStepUp: boolean;
  disabled: boolean;
  save: () => void;
  verify: () => void;
}) {
  const { note, ...button } = props;
  return (
    <>
      <SaveButton {...button} />
      <p role="status" className="settings-help">
        {note}
      </p>
    </>
  );
}

function PrCopy(props: {
  choice: OpenPrValue;
  onChange: (v: OpenPrValue) => void;
  unset: boolean;
}) {
  return (
    <>
      <p className="settings-help">{READS_HOST}</p>
      <OpenPrChoice
        name="settings-open-pr"
        value={props.choice}
        onChange={props.onChange}
        unset={props.unset}
      />
      <p className="settings-help">{MERGE_ASKS}</p>
      <p className="settings-help">{NEVER_SKIPPED}</p>
    </>
  );
}

function Loaded(
  props: PrApprovalSectionProps & {
    settings: PrApprovalSettings;
    dev: DevUserSettings | null;
    onSaved: (saved: Saved) => void;
  },
) {
  const [choice, setChoice] = useState<OpenPrValue>(props.settings.open_pr ?? 'ask');
  const draft = useFollowUpDraft(props.dev);
  const { note, needsStepUp, save, verify } = useSave(props, props.onSaved);
  return (
    <section id="pr-approval" className="settings-section" aria-labelledby="pr-approval-heading">
      <h3 id="pr-approval-heading">Pull requests</h3>
      <PrCopy choice={choice} onChange={setChoice} unset={props.settings.open_pr === null} />
      {props.dev && <FollowUpGroup draft={draft} />}
      <SaveRow
        {...{ note, needsStepUp, verify }}
        disabled={draft.invalid}
        save={() => save(choice, draft.body)}
      />
    </section>
  );
}

export function PrApprovalSection(props: PrApprovalSectionProps) {
  const [settings, setSettings] = usePrApprovalSettings(props.gate, true, props.onUnauthorized);
  const [dev, setDev] = useDevSettings(props.gate, props.onUnauthorized);
  if (!settings || dev === undefined) return null;
  const onSaved = (saved: Saved): void => {
    setSettings(saved.approval);
    if (saved.dev) setDev(saved.dev);
  };
  return <Loaded {...props} settings={settings} dev={dev} onSaved={onSaved} />;
}

import { useId, type ChangeEvent } from 'react';
import type { ComputerSettings } from '@magnet/api-contract';
import {
  SIZE_FAILURE_TEXT,
  SIZE_FIELDS,
  SIZE_PRESETS,
  SIZE_LABELS,
  SIZE_REFUSAL_TEXT,
  bootedSize,
  describeSize,
  inputLimitsOf,
  limitsOf,
  presetDraft,
  rangeProblem,
  resolvedStored,
  sizePending,
  type SizeField,
  type SizePreset,
} from './sizeRange';
import type { ComputerSettingsControl } from './useComputerSettings';

const DEFAULT_KEY = {
  vcpus: 'default_vcpus',
  mem_mib: 'default_mem_mib',
  workspace_gib: 'default_workspace_gib',
} as const;
const SIZE_NOTE = 'Changes apply when the computer restarts. Disk can only grow.';

interface InputProps {
  settings: ComputerSettingsControl;
  saved: ComputerSettings;
  field: SizeField;
}

/** The typed text as a size: empty is the default (null), anything else the number it reads as. */
function parse(event: ChangeEvent<HTMLInputElement>): number | null {
  return event.target.value === '' ? null : Number(event.target.value);
}

interface NumberProps extends InputProps {
  id: string;
  min: number;
  max: number;
  describedBy: string;
  invalid: boolean;
}

function NumberInput({ settings, saved, field, id, min, max, describedBy, invalid }: NumberProps) {
  return (
    <input
      id={id}
      type="number"
      className="placement-size-input"
      inputMode="numeric"
      step={1}
      min={min}
      max={max}
      value={settings.draft[field] ?? ''}
      placeholder={String(saved[DEFAULT_KEY[field]])}
      disabled={settings.saving}
      aria-invalid={invalid ? 'true' : undefined}
      aria-describedby={describedBy}
      onChange={(event) => settings.edit({ [field]: parse(event) })}
    />
  );
}

function SizeProblem({ id, text }: { id: string; text: string | null }) {
  if (text === null) return null;
  return (
    <span id={id} className="placement-size-problem">
      {text}
    </span>
  );
}

function SizeInput({ settings, saved, field }: InputProps) {
  const helpId = useId();
  const problemId = useId();
  const { name, unit } = SIZE_LABELS[field];
  const { min, max } = limitsOf(saved, field);
  const problem = rangeProblem(saved, settings.draft, field);
  return (
    <div className="placement-size-field">
      <label className="placement-size-label" htmlFor={`${helpId}-input`}>
        {`${name} (${unit})`}
      </label>
      <NumberInput
        {...{ settings, saved, field, ...inputLimitsOf(saved, field) }}
        id={`${helpId}-input`}
        describedBy={problem ? `${helpId} ${problemId}` : helpId}
        invalid={problem !== null}
      />
      <span id={helpId} className="placement-option-help">
        {`From ${min} to ${max} ${unit}. Leave empty for the default.`}
      </span>
      <SizeProblem id={problemId} text={problem} />
    </div>
  );
}

const PRESET_ORDER: readonly SizePreset[] = ['standard', 'dev'];

interface PresetProps {
  settings: ComputerSettingsControl;
  saved: ComputerSettings;
  preset: SizePreset;
}

function PresetButton({ settings, saved, preset }: PresetProps) {
  const fill = presetDraft(saved, preset);
  const pressed = SIZE_FIELDS.every((field) => settings.draft[field] === fill[field]);
  return (
    <button
      type="button"
      className="placement-size-preset"
      aria-pressed={pressed}
      disabled={settings.saving}
      onClick={() => settings.edit(fill)}
    >
      {SIZE_PRESETS[preset].label}
    </button>
  );
}

/** Standard and Dev buttons that only fill the size inputs; saving is the form's Save. */
function Presets({ settings, saved }: Omit<PresetProps, 'preset'>) {
  return (
    <div className="placement-size-presets" role="group" aria-label="Size presets">
      {PRESET_ORDER.map((preset) => (
        <PresetButton key={preset} settings={settings} saved={saved} preset={preset} />
      ))}
    </div>
  );
}

/** "Now: …" from the booted size and "After restart: …" when the stored size differs. */
function Pending({ saved }: { saved: ComputerSettings }) {
  const booted = bootedSize(saved);
  if (booted === null) return null;
  return (
    <p className="placement-size-now">
      <span>{`Now: ${describeSize(booted)}`}</span>
      {sizePending(saved) && <span>{`After restart: ${describeSize(resolvedStored(saved))}`}</span>}
    </p>
  );
}

function Failure({
  settings,
  saved,
}: {
  settings: ComputerSettingsControl;
  saved: ComputerSettings;
}) {
  const refusal = settings.sizeRefusal;
  const reason = saved.size_failure_reason;
  const text = refusal
    ? SIZE_REFUSAL_TEXT[refusal]
    : reason
      ? (SIZE_FAILURE_TEXT[reason] ??
        'The new size did not apply, so the computer kept its old size.')
      : undefined;
  if (!text) return null;
  return (
    <p className="placement-size-problem" role="alert">
      {text}
    </p>
  );
}

/**
 * The size of an agent's own computer: CPU, memory and disk inputs inside their allowed range,
 * what the computer runs with now against what it will run with after a restart, and why a size
 * did not apply. Shown only under "Its own computer".
 * @param props - the settings control.
 * @returns the size fields, or nothing while the settings are not loaded.
 */
export function ComputerSize({ settings }: { settings: ComputerSettingsControl }) {
  const { saved } = settings;
  if (saved === null) return null;
  return (
    <div className="placement-size placement-files" role="group" aria-label="Computer size">
      <Presets settings={settings} saved={saved} />
      {SIZE_FIELDS.map((field) => (
        <SizeInput key={field} settings={settings} saved={saved} field={field} />
      ))}
      <p className="placement-option-help">{SIZE_NOTE}</p>
      <Pending saved={saved} />
      <Failure settings={settings} saved={saved} />
    </div>
  );
}

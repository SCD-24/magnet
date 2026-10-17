import { useRef, type KeyboardEvent } from 'react';
import { arrowTarget } from '../agents/RoleCards';
import { PRESETS, WEEKDAY_NAMES, type PresetId, type Schedule } from './schedulePresets';
import { scheduleText } from './scheduleText';

const REPEATS_LABEL_ID = 'routine-repeats-label';
const SCHEDULE_ERROR_ID = 'routine-schedule-error';
const MONTH_DAYS = Array.from({ length: 28 }, (_, i) => i + 1);
const DAYS_IN_WEEK = 7;
/** Weekday numbers (0 = Sunday) starting on Monday. */
const WEEK_ORDER = Array.from({ length: DAYS_IN_WEEK }, (_, i) => (i + 1) % DAYS_IN_WEEK);

/** Props shared by the schedule controls. */
export interface ScheduleFieldsProps {
  schedule: Schedule;
  /** Cron text of the current schedule; Custom starts from it. */
  cron: string;
  disabled: boolean;
  error: string | undefined;
  onChange: (change: Partial<Schedule>) => void;
}

interface SegmentedProps {
  value: PresetId;
  disabled: boolean;
  onPick: (preset: PresetId) => void;
}

function useArrowKeys(onPick: (preset: PresetId) => void) {
  const group = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const target = arrowTarget(event.key, index, PRESETS.length);
    if (target === null) return;
    event.preventDefault();
    onPick(PRESETS[target].id);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[target]?.focus();
  };
  return { group, onKeyDown };
}

function Segment(props: {
  preset: (typeof PRESETS)[number];
  selected: boolean;
  disabled: boolean;
  onClick: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const { preset, selected, disabled, onClick, onKeyDown } = props;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      tabIndex={selected ? 0 : -1}
      disabled={disabled}
      className="routine-segment"
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      {preset.label}
    </button>
  );
}

function Segmented({ value, disabled, onPick }: SegmentedProps) {
  const { group, onKeyDown } = useArrowKeys(onPick);
  return (
    <div
      ref={group}
      role="radiogroup"
      aria-labelledby={REPEATS_LABEL_ID}
      className="routine-segments"
    >
      {PRESETS.map((preset, index) => (
        <Segment
          key={preset.id}
          preset={preset}
          selected={preset.id === value}
          disabled={disabled}
          onClick={() => onPick(preset.id)}
          onKeyDown={(event) => onKeyDown(event, index)}
        />
      ))}
    </div>
  );
}

function describedBy(error: string | undefined): string | undefined {
  return error ? SCHEDULE_ERROR_ID : undefined;
}

function TimeField({ schedule, disabled, error, onChange }: ScheduleFieldsProps) {
  return (
    <div className="field">
      <label htmlFor="routine-time">Time</label>
      <input
        id="routine-time"
        type="time"
        value={schedule.time}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(error)}
        onChange={(event) => onChange({ time: event.target.value })}
      />
    </div>
  );
}

function MinuteField({ schedule, disabled, error, onChange }: ScheduleFieldsProps) {
  const { minute } = schedule;
  return (
    <div className="field">
      <label htmlFor="routine-minute">Minutes past the hour</label>
      <input
        id="routine-minute"
        type="number"
        min={0}
        max={59}
        value={Number.isNaN(minute) ? '' : minute}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(error)}
        onChange={(event) => onChange({ minute: event.target.valueAsNumber })}
      />
    </div>
  );
}

function WeekdayField({ schedule, disabled, onChange }: ScheduleFieldsProps) {
  return (
    <div className="field">
      <label htmlFor="routine-weekday">Day of the week</label>
      <select
        id="routine-weekday"
        value={schedule.weekday}
        disabled={disabled}
        onChange={(event) => onChange({ weekday: Number(event.target.value) })}
      >
        {WEEK_ORDER.map((day) => (
          <option key={day} value={day}>
            {WEEKDAY_NAMES[day]}
          </option>
        ))}
      </select>
    </div>
  );
}

function MonthDayField({ schedule, disabled, onChange }: ScheduleFieldsProps) {
  return (
    <div className="field">
      <label htmlFor="routine-monthday">Day of the month</label>
      <select
        id="routine-monthday"
        value={schedule.monthDay}
        disabled={disabled}
        onChange={(event) => onChange({ monthDay: Number(event.target.value) })}
      >
        {MONTH_DAYS.map((day) => (
          <option key={day} value={day}>
            {day}
          </option>
        ))}
      </select>
    </div>
  );
}

function CustomField({ schedule, disabled, error, onChange }: ScheduleFieldsProps) {
  return (
    <div className="field">
      <label htmlFor="routine-cron">Cron expression</label>
      <input
        id="routine-cron"
        type="text"
        value={schedule.custom}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(error)}
        onChange={(event) => onChange({ custom: event.target.value })}
      />
      <p className="settings-help">Five fields: minute, hour, day of month, month, weekday.</p>
    </div>
  );
}

function Detail(props: ScheduleFieldsProps) {
  switch (props.schedule.preset) {
    case 'hourly':
      return <MinuteField {...props} />;
    case 'daily':
    case 'weekdays':
      return <TimeField {...props} />;
    case 'weekly':
      return (
        <>
          <WeekdayField {...props} />
          <TimeField {...props} />
        </>
      );
    case 'monthly':
      return (
        <>
          <MonthDayField {...props} />
          <TimeField {...props} />
        </>
      );
    default:
      return <CustomField {...props} />;
  }
}

/**
 * Plain-words summary of when the routine runs.
 * @param props - the cron text and timezone.
 * @returns the preview line, or nothing while the schedule is incomplete.
 */
export function SchedulePreview({ cron, timezone }: { cron: string; timezone: string }) {
  if (cron === '') return null;
  return (
    <p className="routine-preview" aria-live="polite">
      <span className="routine-preview-label">Runs</span>
      {` ${scheduleText(cron)} (${timezone})`}
    </p>
  );
}

/**
 * The "Repeats" control and the detail fields of the chosen preset.
 * @param props - the schedule, its error and the change handler.
 * @returns the fields.
 */
export function ScheduleFields(props: ScheduleFieldsProps) {
  const { schedule, cron, disabled, error, onChange } = props;
  const pick = (preset: PresetId): void => {
    onChange(preset === 'custom' && cron ? { preset, custom: cron } : { preset });
  };
  return (
    <>
      <p id={REPEATS_LABEL_ID} className="new-agent-label">
        Repeats
      </p>
      <Segmented value={schedule.preset} disabled={disabled} onPick={pick} />
      <Detail {...props} />
      <p id={SCHEDULE_ERROR_ID} role="alert" className="field-error">
        {error}
      </p>
    </>
  );
}

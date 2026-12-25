import { useEffect, useId, useState, type Dispatch, type SetStateAction } from 'react';
import { FOLLOW_UP_DAYS_DEFAULT, FOLLOW_UP_DAYS_MAX } from '@magnet/api-contract/plan';
import type { DevUserSettings, PutDevUserSettingsBody } from '@magnet/api-contract/plan-view';
import { isUnauthorized } from '../api';
import type { GateApi } from '../gateApi';

const DAYS_MIN = 1;
const GROUP = 'After a pull request is opened';
const SWITCH_LABEL = 'Follow it up: read the checks and review comments and fix what they ask for';
const DAYS_LABEL = 'for how many days';
const DAYS_ERROR = `Enter a whole number of days from ${DAYS_MIN} to ${FOLLOW_UP_DAYS_MAX}.`;

export function useDevSettings(
  gate: GateApi,
  onUnauthorized?: () => void,
): [
  DevUserSettings | null | undefined,
  Dispatch<SetStateAction<DevUserSettings | null | undefined>>,
] {
  const [settings, setSettings] = useState<DevUserSettings | null | undefined>(undefined);
  useEffect(() => {
    let current = true;
    gate
      .getDevSettings()
      .then((read) => current && setSettings(read))
      .catch((error: unknown) => {
        if (!current) return;
        if (isUnauthorized(error)) return onUnauthorized?.();
        setSettings(null);
      });
    return () => {
      current = false;
    };
  }, [gate, onUnauthorized]);
  return [settings, setSettings];
}

export interface FollowUpDraft {
  follow: boolean;
  days: string;
  setFollow: (next: boolean) => void;
  setDays: (next: string) => void;
  invalid: boolean;
  body: PutDevUserSettingsBody | undefined;
}

export function useFollowUpDraft(saved: DevUserSettings | null): FollowUpDraft {
  const [follow, setFollow] = useState(saved?.follow_up ?? true);
  const [days, setDays] = useState(String(saved?.follow_up_days ?? FOLLOW_UP_DAYS_DEFAULT));
  const count = Number(days);
  const valid = days.trim() !== '' && Number.isInteger(count);
  const inRange = valid && count >= DAYS_MIN && count <= FOLLOW_UP_DAYS_MAX;
  const invalid = saved !== null && !inRange;
  const changed = saved !== null && (follow !== saved.follow_up || count !== saved.follow_up_days);
  const body = inRange && changed ? { follow_up: follow, follow_up_days: count } : undefined;
  return { follow, days, setFollow, setDays, invalid, body };
}

function DaysInput({ id, draft }: { id: string; draft: FollowUpDraft }) {
  return (
    <div className="gate-days">
      <label htmlFor={`${id}-days`}>{DAYS_LABEL}</label>
      <input
        type="number"
        id={`${id}-days`}
        min={DAYS_MIN}
        max={FOLLOW_UP_DAYS_MAX}
        step={1}
        inputMode="numeric"
        value={draft.days}
        aria-invalid={draft.invalid}
        aria-describedby={draft.invalid ? `${id}-days-error` : undefined}
        onChange={(event) => draft.setDays(event.target.value)}
      />
    </div>
  );
}

export function FollowUpGroup({ draft }: { draft: FollowUpDraft }) {
  const id = useId();
  return (
    <fieldset className="gate-choice">
      <legend>{GROUP}</legend>
      <div className="gate-check">
        <input
          type="checkbox"
          role="switch"
          id={`${id}-follow`}
          checked={draft.follow}
          onChange={(event) => draft.setFollow(event.target.checked)}
        />
        <label htmlFor={`${id}-follow`}>{SWITCH_LABEL}</label>
      </div>
      <DaysInput id={id} draft={draft} />
      {draft.invalid && (
        <p id={`${id}-days-error`} role="alert" className="settings-help">
          {DAYS_ERROR}
        </p>
      )}
    </fieldset>
  );
}

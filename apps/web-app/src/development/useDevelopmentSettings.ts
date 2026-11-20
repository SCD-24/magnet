import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DevSettingKey,
  DevSettingsView,
  PutDevSettingsBody,
} from '@magnet/api-contract/dev-settings';
import { ApiError, isUnauthorized } from '../api';
import type { DevelopmentApi } from './developmentApi';

/** The effective values of the keys that are on, each with where it came from. */
export type DevelopmentValues = DevSettingsView['values'];

/** Why the last write did not stick. */
export interface WriteProblem {
  /** The first key the write named. */
  key: DevSettingKey;
  /** True when the server wants a step-up sign-in first. */
  stepUp: boolean;
}

/** What the development settings page reads and calls. */
export interface DevelopmentSettings {
  /** The values; undefined while loading, and when the read failed. */
  values: DevelopmentValues | undefined;
  /** True once a read failed or the deployment answered that the feature is off. */
  loadFailed: boolean;
  /** The last write that was rolled back; cleared by the next write. */
  problem: WriteProblem | undefined;
  /** Sets or clears keys: shown at once, rolled back when the write fails, read again after. */
  write: (body: PutDevSettingsBody) => Promise<void>;
}

/** The values as the body would leave them: set keys from the user, cleared keys back to default. */
function applyBody(values: DevelopmentValues, body: PutDevSettingsBody): DevelopmentValues {
  const next: DevelopmentValues = { ...values };
  for (const [key, value] of Object.entries(body.set ?? {})) {
    next[key as DevSettingKey] = { value, source: 'user' };
  }
  for (const key of body.clear ?? []) delete next[key];
  return next;
}

/** The first key a write names. */
function firstKey(body: PutDevSettingsBody): DevSettingKey {
  return (Object.keys(body.set ?? {})[0] ?? body.clear?.[0]) as DevSettingKey;
}

/** Reads the user's development settings once and again on demand. */
function useDevelopmentRead(client: DevelopmentApi) {
  const [values, setValues] = useState<DevelopmentValues | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const current = useRef(values);
  current.current = values;
  const read = useCallback(async (): Promise<void> => {
    const view = await client.get();
    if (view === null) throw new Error('development settings are off');
    setValues(view.values);
  }, [client]);
  useEffect(() => {
    let live = true;
    read().catch(() => live && setLoadFailed(true));
    return () => {
      live = false;
    };
  }, [read]);
  return { values, setValues, loadFailed, read, current };
}

/**
 * Loads the user's development settings and writes them one change at a time. Named apart from
 * the follow-up group's `useDevSettings`, which reads another store.
 * @param client - the development client.
 * @param onUnauthorized - called when a call shows the session is gone.
 * @returns the values and the write call.
 */
export function useDevelopmentSettings(
  client: DevelopmentApi,
  onUnauthorized: () => void,
): DevelopmentSettings {
  const { values, setValues, loadFailed, read, current } = useDevelopmentRead(client);
  const [problem, setProblem] = useState<WriteProblem | undefined>(undefined);
  const write = useCallback(
    async (body: PutDevSettingsBody): Promise<void> => {
      const before = current.current ?? {};
      setProblem(undefined);
      setValues(applyBody(before, body));
      try {
        await client.put(body);
      } catch (error) {
        setValues(before);
        if (isUnauthorized(error)) return onUnauthorized();
        const stepUp = error instanceof ApiError && error.code === 'step_up_required';
        return setProblem({ key: firstKey(body), stepUp });
      }
      await read().catch(() => undefined);
    },
    [client, current, onUnauthorized, read, setValues],
  );
  return { values, loadFailed, problem, write };
}

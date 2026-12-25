import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DevSettingKey,
  DevSettingsView,
  PutDevSettingsBody,
} from '@magnet/api-contract/dev-settings';
import { ApiError, isUnauthorized } from '../api';
import type { DevelopmentApi } from './developmentApi';

export type DevelopmentValues = DevSettingsView['values'];

export interface WriteProblem {
  key: DevSettingKey;
  stepUp: boolean;
}

export interface DevelopmentSettings {
  values: DevelopmentValues | undefined;
  loadFailed: boolean;
  problem: WriteProblem | undefined;
  write: (body: PutDevSettingsBody) => Promise<void>;
}

function applyBody(values: DevelopmentValues, body: PutDevSettingsBody): DevelopmentValues {
  const next: DevelopmentValues = { ...values };
  for (const [key, value] of Object.entries(body.set ?? {})) {
    next[key as DevSettingKey] = { value, source: 'user' };
  }
  for (const key of body.clear ?? []) delete next[key];
  return next;
}

function firstKey(body: PutDevSettingsBody): DevSettingKey {
  return (Object.keys(body.set ?? {})[0] ?? body.clear?.[0]) as DevSettingKey;
}

function useDevelopmentRead(client: DevelopmentApi, onUnauthorized: () => void) {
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
    read().catch((error: unknown) => {
      if (!live) return;
      if (isUnauthorized(error)) return onUnauthorized();
      setLoadFailed(true);
    });
    return () => {
      live = false;
    };
  }, [read, onUnauthorized]);
  return { values, setValues, loadFailed, read, current };
}

export function useDevelopmentSettings(
  client: DevelopmentApi,
  onUnauthorized: () => void,
): DevelopmentSettings {
  const { values, setValues, loadFailed, read, current } = useDevelopmentRead(
    client,
    onUnauthorized,
  );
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
      await read().catch((error: unknown) => {
        if (isUnauthorized(error)) onUnauthorized();
      });
    },
    [client, current, onUnauthorized, read, setValues],
  );
  return { values, loadFailed, problem, write };
}

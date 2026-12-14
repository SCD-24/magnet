import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { SecretWhereMap } from '../secretWhere';
import { isSecretAuthError, type SecretsApi } from '../secretsApi';

/**
 * Where the state of the secrets stands:
 * - `absent`: the client has no way to ask, or the server answered 404 (it does not report this
 *   yet). The column is not shown; the page stays as it was and says nothing it cannot know.
 * - `loading`: the first read is in flight.
 * - `ready`: `map` holds the server's answer.
 * - `failed`: the read failed; every row says "Can't tell".
 */
export type WherePhase = 'absent' | 'loading' | 'ready' | 'failed';

/** The state read and the way to read it again. */
export interface WhereControl {
  phase: WherePhase;
  map: SecretWhereMap;
  /** True while a read runs after a failed one, so Retry can say so. */
  retrying: boolean;
  /** Reads the state again; resolves to the answer, or null when it failed or a newer read took over. */
  reload: () => Promise<SecretWhereMap | null>;
}

interface Held {
  phase: WherePhase;
  map: SecretWhereMap;
}

const isMissing = (error: unknown): boolean =>
  error instanceof ApiError && error.code === 'not_found';

/** Reads again whenever the page becomes visible: the user flips between the Computer tab and here. */
function useReloadOnVisible(reload: () => Promise<unknown>): void {
  useEffect(() => {
    const onChange = (): void => {
      if (document.visibilityState === 'visible') void reload();
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [reload]);
}

/** One read; it only answers while it is the latest. A failure keeps no map. */
async function readWhere(
  secrets: SecretsApi,
  ticket: { current: number },
  apply: (held: Held) => void,
  onUnauthorized: () => void,
): Promise<SecretWhereMap | null> {
  ticket.current += 1;
  const mine = ticket.current;
  try {
    const map = await secrets.where?.();
    if (map === undefined || mine !== ticket.current) return null;
    apply({ phase: 'ready', map });
    return map;
  } catch (error) {
    if (mine !== ticket.current) return null;
    if (isSecretAuthError(error)) onUnauthorized();
    apply({ phase: isMissing(error) ? 'absent' : 'failed', map: {} });
    return null;
  }
}

/**
 * Loads where each secret works. Only the latest read may answer. A failure never becomes a
 * state: the phase says `failed` and no map is kept.
 * @param secrets - the secrets client.
 * @param onUnauthorized - called when the session ended.
 * @returns the phase, the answer and the reader.
 */
export function useSecretWhere(secrets: SecretsApi, onUnauthorized: () => void): WhereControl {
  const [held, setHeld] = useState<Held>({ phase: secrets.where ? 'loading' : 'absent', map: {} });
  const [retrying, setRetrying] = useState(false);
  const ticket = useRef(0);
  const absent = useRef(!secrets.where);
  const apply = useCallback((next: Held) => {
    if (next.phase === 'absent') absent.current = true;
    setHeld(next);
  }, []);
  const reload = useCallback(async (): Promise<SecretWhereMap | null> => {
    // A 404 means this server does not report the state; do not ask again.
    if (!secrets.where || absent.current) return null;
    setRetrying(true);
    const map = await readWhere(secrets, ticket, apply, onUnauthorized);
    setRetrying(false);
    return map;
  }, [secrets, onUnauthorized, apply]);
  useEffect(() => {
    absent.current = !secrets.where;
    void reload();
    return () => void (ticket.current += 1);
  }, [secrets, reload]);
  useReloadOnVisible(reload);
  return { ...held, retrying, reload };
}

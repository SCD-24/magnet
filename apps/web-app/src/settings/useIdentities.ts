import { useCallback, useEffect, useState } from 'react';
import { ApiError, type Api, type ChannelIdentity } from '../api';

const FAILED = 'Could not reach your linked channels. Try again.';

/** What useIdentities returns. */
export interface Identities {
  /** Null until the first load finishes. */
  items: ChannelIdentity[] | null;
  status: string;
  reload: () => void;
  unlink: (id: string) => void;
  makeDefault: (id: string) => void;
}

async function fetchAll(api: Api): Promise<ChannelIdentity[]> {
  const all: ChannelIdentity[] = [];
  let pageToken: string | undefined;
  do {
    const page = await api.listChannelIdentities({ pageToken });
    all.push(...page.identities);
    pageToken = page.nextPageToken ? page.nextPageToken : undefined;
  } while (pageToken);
  return all;
}

function useFail(onUnauthorized: () => void, setStatus: (text: string) => void) {
  return useCallback(
    (error: unknown) => {
      const expired = error instanceof ApiError && error.code === 'unauthorized';
      if (expired) onUnauthorized();
      else setStatus(FAILED);
    },
    [onUnauthorized, setStatus],
  );
}

/**
 * Loads the linked channel identities and offers unlink and set-default.
 * @param api - backend client.
 * @param onUnauthorized - called when the session ended.
 * @returns identities, a status message and actions.
 */
export function useIdentities(api: Api, onUnauthorized: () => void): Identities {
  const [items, setItems] = useState<ChannelIdentity[] | null>(null);
  const [status, setStatus] = useState('');
  const fail = useFail(onUnauthorized, setStatus);
  const reload = useCallback(() => {
    fetchAll(api).then(setItems).catch(fail);
  }, [api, fail]);
  const act = (run: () => Promise<unknown>, done: string): void => {
    run()
      .then(() => setStatus(done))
      .then(reload)
      .catch(fail);
  };
  useEffect(() => reload(), [reload]);
  return {
    items,
    status,
    reload,
    unlink: (id) => act(() => api.unlinkChannelIdentity(id), 'Channel unlinked.'),
    makeDefault: (id) => act(() => api.setDefaultChannelIdentity(id), 'Default channel updated.'),
  };
}

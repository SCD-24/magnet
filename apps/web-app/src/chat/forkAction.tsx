import { createContext, useContext, type ReactNode } from 'react';

export const FORK_HERE_LABEL = 'Fork from here';
export const FORK_HERE_HINT = 'New chat with the messages up to and including this reply';

type ForkAt = (messageId: string) => void;

const ForkContext = createContext<ForkAt | undefined>(undefined);

export function ForkActionProvider({ forkAt, children }: { forkAt?: ForkAt; children: ReactNode }) {
  return <ForkContext.Provider value={forkAt}>{children}</ForkContext.Provider>;
}

export function ForkHereButton({ messageId }: { messageId?: string }) {
  const forkAt = useContext(ForkContext);
  if (!forkAt || messageId === undefined) return null;
  return (
    <button
      type="button"
      className="copy-button reply-fork"
      title={FORK_HERE_HINT}
      aria-label={`${FORK_HERE_LABEL} (${FORK_HERE_HINT.toLowerCase()})`}
      onClick={() => forkAt(messageId)}
    >
      {FORK_HERE_LABEL}
    </button>
  );
}

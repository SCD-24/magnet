import { createContext, useContext, type ReactNode } from 'react';

/** Copy of the reply menu item that forks the chat at that reply. */
export const FORK_HERE_LABEL = 'Fork from here';
/** What a fork at a reply keeps, said where the item is offered. */
export const FORK_HERE_HINT = 'New chat with the messages up to and including this reply';

/** Forks the open chat at a reply, by its message id. */
type ForkAt = (messageId: string) => void;

const ForkContext = createContext<ForkAt | undefined>(undefined);

/**
 * Offers 'Fork from here' on the replies inside it.
 * @param props - the fork action (none: the item is not offered) and the thread.
 * @returns the provider.
 */
export function ForkActionProvider({ forkAt, children }: { forkAt?: ForkAt; children: ReactNode }) {
  return <ForkContext.Provider value={forkAt}>{children}</ForkContext.Provider>;
}

/**
 * The 'Fork from here' item of a reply's menu, when the chat offers it.
 * @param props - the reply's message id; none for a reply that cannot be forked at.
 * @returns the button, or nothing.
 */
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

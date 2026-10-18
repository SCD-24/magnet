import { createContext, useContext, useState, type ReactNode } from 'react';
import { CopyAnnounceContext } from './useCopy';

const CopyMessageContext = createContext('');

/** The latest copy outcome ("Copied" / "Couldn't copy") or '', for the thread's live region. */
export function useCopyMessage(): string {
  return useContext(CopyMessageContext);
}

/**
 * Collects copy outcomes from a thread's copy buttons. The thread renders the message in its
 * single polite live region, since the visible label change alone isn't announced reliably.
 * @param props - the thread content.
 * @returns the content with the announcer contexts.
 */
export function CopyAnnouncerProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState('');
  return (
    <CopyAnnounceContext.Provider value={setMessage}>
      <CopyMessageContext.Provider value={message}>{children}</CopyMessageContext.Provider>
    </CopyAnnounceContext.Provider>
  );
}

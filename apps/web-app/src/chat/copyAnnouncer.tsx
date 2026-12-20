import { createContext, useContext, useState, type ReactNode } from 'react';
import { CopyAnnounceContext } from './useCopy';

const CopyMessageContext = createContext('');

export function useCopyMessage(): string {
  return useContext(CopyMessageContext);
}

export function CopyAnnouncerProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState('');
  return (
    <CopyAnnounceContext.Provider value={setMessage}>
      <CopyMessageContext.Provider value={message}>{children}</CopyMessageContext.Provider>
    </CopyAnnounceContext.Provider>
  );
}

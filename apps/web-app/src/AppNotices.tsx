import type { ReactNode } from 'react';
import { ProviderSetupCard } from './onboarding/ProviderSetupCard';

/** A polite status line. */
export function Status({ text }: { text: string }) {
  return (
    <p className="notice" role="status">
      {text}
    </p>
  );
}

/** Content followed by the account menu fallback. */
export function WithMenu({ children, menu }: { children: ReactNode; menu: ReactNode }) {
  return (
    <>
      {children}
      <div className="account-fallback">{menu}</div>
    </>
  );
}

/** The connect-a-provider setup card with the account menu. */
export function GatedNotice({ menu, onConnect }: { menu: ReactNode; onConnect: () => void }) {
  return (
    <WithMenu menu={menu}>
      <ProviderSetupCard onConnect={onConnect} />
    </WithMenu>
  );
}

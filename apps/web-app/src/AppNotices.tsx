import type { ReactNode } from 'react';
import { ProviderSetupCard } from './onboarding/ProviderSetupCard';

export function Status({ text }: { text: string }) {
  return (
    <p className="notice" role="status">
      {text}
    </p>
  );
}

export function WithMenu({ children, menu }: { children: ReactNode; menu: ReactNode }) {
  return (
    <>
      {children}
      <div className="account-fallback">{menu}</div>
    </>
  );
}

export function GatedNotice({ menu, onConnect }: { menu: ReactNode; onConnect: () => void }) {
  return (
    <WithMenu menu={menu}>
      <ProviderSetupCard onConnect={onConnect} />
    </WithMenu>
  );
}

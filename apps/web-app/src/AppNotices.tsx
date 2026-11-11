import type { ReactNode } from 'react';

/** A polite status line. */
export function Status({ text }: { text: string }) {
  return (
    <p className="notice" role="status">
      {text}
    </p>
  );
}

function ConnectNotice({ onConnect }: { onConnect: () => void }) {
  return (
    <div className="notice">
      <p>Connect a model provider to start using your agents.</p>
      <button type="button" className="button button-primary" onClick={onConnect}>
        Connect a model provider
      </button>
    </div>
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

/** The connect-a-provider notice with the account menu. */
export function GatedNotice({ menu, onConnect }: { menu: ReactNode; onConnect: () => void }) {
  return (
    <WithMenu menu={menu}>
      <ConnectNotice onConnect={onConnect} />
    </WithMenu>
  );
}

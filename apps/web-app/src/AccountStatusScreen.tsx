import { useEffect, useRef } from 'react';

/** Props of AccountStatusScreen. */
export interface AccountStatusScreenProps {
  status: 'pending' | 'rejected' | 'suspended';
  onSignOut: () => void;
}

const COPY = {
  pending: {
    title: 'Awaiting approval',
    text: 'Your account has been created and is waiting for an administrator to approve it. Check back later.',
  },
  rejected: {
    title: 'Access denied',
    text: 'Your sign-up was not approved, so you cannot use this app.',
  },
  suspended: {
    title: 'Account suspended',
    text: 'Your account is suspended because this server is over its account limit. Your data is kept. An administrator can restore your access by renewing the license.',
  },
};

/**
 * Shown instead of the app when the account is pending approval or rejected.
 * @param props - which state, and the sign-out handler.
 * @returns the screen.
 */
export function AccountStatusScreen({ status, onSignOut }: AccountStatusScreenProps) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const { title: heading, text } = COPY[status];
  return (
    <section className="notice" aria-labelledby="account-status-title">
      <h1 id="account-status-title" ref={title} tabIndex={-1}>
        {heading}
      </h1>
      <p>{text}</p>
      <button type="button" className="button button-primary" onClick={onSignOut}>
        Sign out
      </button>
    </section>
  );
}

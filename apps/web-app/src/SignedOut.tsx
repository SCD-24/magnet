import { useEffect, useRef, useState } from 'react';
import type { AuthClient } from './auth';
import { rememberPendingApproval } from './deepLink';
import { rememberPendingSettings } from './settingsLink';
import type { SignedOutReason } from './useSession';

const UNREACHABLE = 'Could not reach sign-in. Try again.';

/** Props of the signed-out view. */
export interface SignedOutProps {
  auth: AuthClient;
  signInError?: string;
  reason: SignedOutReason | null;
}

/**
 * Starts sign-in once per mount when the user never had a session and no error is pending.
 * @param auth - auth client.
 * @param active - true when an automatic redirect should happen.
 * @param onFail - called if starting sign-in rejects.
 */
function useAutoSignIn(auth: AuthClient, active: boolean, onFail: () => void): void {
  const started = useRef(false);
  useEffect(() => {
    if (!active || started.current) return;
    started.current = true;
    rememberPendingApproval();
    rememberPendingSettings();
    Promise.resolve(auth.signIn()).catch(onFail);
  }, [active, auth, onFail]);
}

/**
 * Signed-out view: redirects to sign-in when there was no session, else offers a button.
 * @param props - auth client, optional callback error and why the user is signed out.
 * @returns the redirect status or the sign-in notice.
 */
export function SignedOut({ auth, signInError, reason }: SignedOutProps) {
  const [failed, setFailed] = useState(false);
  const redirecting = reason === 'noSession' && !signInError && !failed;
  useAutoSignIn(auth, redirecting, () => setFailed(true));
  if (redirecting) {
    return (
      <p className="notice" role="status">
        Redirecting to sign-in…
      </p>
    );
  }
  return <SignInPrompt auth={auth} error={signInError ?? (failed ? UNREACHABLE : undefined)} />;
}

/**
 * The sign-in notice with an optional error and a button.
 * @param props - auth client and error text.
 * @returns the notice.
 */
function SignInPrompt({ auth, error }: { auth: AuthClient; error?: string }) {
  return (
    <div className="notice">
      {error && (
        <p className="notice-error" role="alert">
          {error}
        </p>
      )}
      <p>Sign in to talk to your agents</p>
      <button
        type="button"
        className="button button-primary"
        onClick={() => {
          rememberPendingApproval();
          rememberPendingSettings();
          void auth.signIn();
        }}
      >
        Sign in
      </button>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import type { AuthClient } from './auth';
import { rememberPendingApproval } from './deepLink';
import { rememberPendingSettings } from './settingsLink';
import type { SignedOutReason } from './useSession';

const UNREACHABLE = 'Could not reach sign-in. Try again.';

export interface SignedOutProps {
  auth: AuthClient;
  signInError?: string;
  reason: SignedOutReason | null;
}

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

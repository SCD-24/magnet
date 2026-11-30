import { createContext, useContext } from 'react';

/** Signs the user out (the OIDC sign-out redirect). */
export type SignOut = () => Promise<void>;

const SignOutContext = createContext<SignOut | undefined>(undefined);

/** Supplies the app's sign-out to the chat, whose /logout command uses it. */
export const SignOutProvider = SignOutContext.Provider;

/**
 * The app's sign-out, when the app provides one.
 * @returns it, or undefined outside the app.
 */
export function useSignOut(): SignOut | undefined {
  return useContext(SignOutContext);
}

import { createContext, useContext } from 'react';

export type SignOut = () => Promise<void>;

const SignOutContext = createContext<SignOut | undefined>(undefined);

export const SignOutProvider = SignOutContext.Provider;

export function useSignOut(): SignOut | undefined {
  return useContext(SignOutContext);
}

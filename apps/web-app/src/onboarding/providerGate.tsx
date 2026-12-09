import { createContext, useContext, type ReactNode } from 'react';

/** What a gated screen needs: how to start connecting a model provider. */
export interface ProviderGate {
  /** Opens the place where a model provider is connected. */
  onConnect: () => void;
}

const ProviderGateContext = createContext<ProviderGate | null>(null);

/**
 * Marks the subtree as gated: no model provider is connected yet.
 * @param props - the gate value (null means not gated: no model provider is missing)
 * and the children it covers.
 * @returns the children inside the gate context.
 */
export function ProviderGateProvider({
  value,
  children,
}: {
  value: ProviderGate | null;
  children: ReactNode;
}) {
  return <ProviderGateContext.Provider value={value}>{children}</ProviderGateContext.Provider>;
}

/**
 * The provider gate, or null when no model provider is missing.
 * @returns the gate value or null.
 */
export function useProviderGate(): ProviderGate | null {
  return useContext(ProviderGateContext);
}

import { createContext, useContext, type ReactNode } from 'react';

export interface ProviderGate {
  onConnect: () => void;
}

const ProviderGateContext = createContext<ProviderGate | null>(null);

export function ProviderGateProvider({
  value,
  children,
}: {
  value: ProviderGate | null;
  children: ReactNode;
}) {
  return <ProviderGateContext.Provider value={value}>{children}</ProviderGateContext.Provider>;
}

export function useProviderGate(): ProviderGate | null {
  return useContext(ProviderGateContext);
}

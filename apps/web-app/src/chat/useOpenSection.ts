import { useEffect, useRef } from 'react';
import type { AgentPanel, AgentPanelSection } from './useAgentPanel';

export interface OpenRequest {
  nonce: number;
  section?: AgentPanelSection;
}

export function useOpenSection(request: OpenRequest | undefined, panel: Pick<AgentPanel, 'show'>) {
  const seen = useRef(request?.nonce);
  const { show } = panel;
  useEffect(() => {
    if (!request || request.nonce === seen.current) return;
    seen.current = request.nonce;
    if (request.section) show(null, request.section);
  }, [request, show]);
}

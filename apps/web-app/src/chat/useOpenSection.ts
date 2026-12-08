import { useEffect, useRef } from 'react';
import type { AgentPanel, AgentPanelSection } from './useAgentPanel';

/** An open-agent request, as `ChatView` gets it. */
export interface OpenRequest {
  nonce: number;
  section?: AgentPanelSection;
}

/**
 * Opens the agent panel on a section when a new open-agent request names one. The request that
 * was there at mount is ignored, like the selection does. It runs after the render that selects
 * the agent, so the tab is remembered for that agent.
 * @param request - the latest open-agent request, if any.
 * @param panel - the agent panel.
 */
export function useOpenSection(request: OpenRequest | undefined, panel: Pick<AgentPanel, 'show'>) {
  const seen = useRef(request?.nonce);
  const { show } = panel;
  useEffect(() => {
    if (!request || request.nonce === seen.current) return;
    seen.current = request.nonce;
    if (request.section) show(null, request.section);
  }, [request, show]);
}

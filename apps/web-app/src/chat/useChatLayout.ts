import { MOBILE_QUERY } from './breakpoints';
import { useAgentPanel } from './useAgentPanel';
import { useMediaQuery } from './useMediaQuery';
import { useRailDrawer } from './useRailDrawer';

/** The agent panel, the phone breakpoint and the phone drawer. */
export function useChatLayout(agentId: string) {
  const panel = useAgentPanel(agentId);
  const mobile = useMediaQuery(MOBILE_QUERY);
  const drawer = useRailDrawer(mobile);
  return { panel, mobile, drawer };
}

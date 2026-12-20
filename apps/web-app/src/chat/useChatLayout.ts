import { MOBILE_QUERY } from './breakpoints';
import { useAgentPanel } from './useAgentPanel';
import { useMediaQuery } from './useMediaQuery';
import { useRailDrawer } from './useRailDrawer';

export function useChatLayout(agentId: string) {
  const panel = useAgentPanel(agentId);
  const mobile = useMediaQuery(MOBILE_QUERY);
  const drawer = useRailDrawer(mobile);
  return { panel, mobile, drawer };
}

import type { NewAgentControl } from '../agents/useNewAgent';
import type { ReviewRoute } from '../review/useReviewRoute';
import type { SharedRoute } from '../files/useSharedRoute';
import type { SettingsRoute } from '../settings/useSettingsRoute';
import type { AgentChatLink } from './AgentMessageCard';

export interface ChatOpening {
  settingsRoute: SettingsRoute;
  reviewRoute: ReviewRoute;
  sharedRoute: SharedRoute;
  newAgent: Pick<NewAgentControl, 'openExisting'>;
}

export function openChatFor(app: ChatOpening): (link: AgentChatLink) => void {
  return (link) => {
    app.settingsRoute.leave();
    app.reviewRoute.leave();
    app.sharedRoute.hide();
    app.newAgent.openExisting(link.agentId, link);
  };
}

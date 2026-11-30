import type { NewAgentControl } from '../agents/useNewAgent';
import type { ReviewRoute } from '../review/useReviewRoute';
import type { SharedRoute } from '../files/useSharedRoute';
import type { SettingsRoute } from '../settings/useSettingsRoute';
import type { AgentChatLink } from './AgentMessageCard';

/** The parts of the app that decide what the main pane shows. */
export interface ChatOpening {
  settingsRoute: SettingsRoute;
  reviewRoute: ReviewRoute;
  sharedRoute: SharedRoute;
  newAgent: Pick<NewAgentControl, 'openExisting'>;
}

/**
 * Opens a chat by its link (a fork's notice), first leaving any full-page view that covers the
 * chat. Focus goes to the composer, as for any other opened chat.
 * @param app - the routes and the agent opener.
 * @returns the opener.
 */
export function openChatFor(app: ChatOpening): (link: AgentChatLink) => void {
  return (link) => {
    app.settingsRoute.leave();
    app.reviewRoute.leave();
    app.sharedRoute.hide();
    app.newAgent.openExisting(link.agentId, link);
  };
}

import { useAgentsRoute } from '../agentsPage/useAgentsRoute';
import { useBrainRoute } from '../brain/useBrainRoute';
import { useOAuthCallbackRoute } from '../connections/OAuthCallback';
import { useConnectionsRoute } from '../connections/useConnectionsRoute';
import { useSharedRoute } from '../files/useSharedRoute';
import { useComputerRoute } from '../sharedComputer/useComputerRoute';
import { useSkillsRoute } from '../skills/useSkillsRoute';
import { useAdminRoute } from '../admin/useAdminRoute';
import { useSystemRoute } from '../system/useSystemRoute';
import { useToolsRoute } from '../tools/useToolsRoute';
import { useReviewRoute } from './useReviewRoute';

/**
 * The full-page views (each tied to its own path) and the OAuth callback.
 * @param enabled - false when there is no signed-in session; the paths are then ignored.
 * @returns the route of each view.
 */
export function useViewRoutes(enabled: boolean) {
  return {
    sharedRoute: useSharedRoute(enabled),
    systemRoute: useSystemRoute(enabled),
    adminRoute: useAdminRoute(enabled),
    computerRoute: useComputerRoute(enabled),
    agentsRoute: useAgentsRoute(enabled),
    skillsRoute: useSkillsRoute(enabled),
    brainRoute: useBrainRoute(enabled),
    toolsRoute: useToolsRoute(enabled),
    connectionsRoute: useConnectionsRoute(enabled),
    reviewRoute: useReviewRoute(enabled),
    oauthCallbackRoute: useOAuthCallbackRoute(enabled),
  };
}

/** The route of each full-page view. */
export type ViewRoutes = ReturnType<typeof useViewRoutes>;

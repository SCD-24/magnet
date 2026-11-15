import { useOAuthCallbackRoute } from '../connections/OAuthCallback';
import { useSharedRoute } from '../files/useSharedRoute';
import { useSettingsRoute } from '../settings/useSettingsRoute';
import { useReviewRoute } from './useReviewRoute';

/**
 * The full-page views (each tied to its own path): Shared files, the settings area (one page at
 * `/settings/<page>`), Review and the OAuth callback.
 * @param enabled - false when there is no signed-in session; the paths are then ignored.
 * @returns the route of each view.
 */
export function useViewRoutes(enabled: boolean) {
  return {
    sharedRoute: useSharedRoute(enabled),
    settingsRoute: useSettingsRoute(enabled),
    reviewRoute: useReviewRoute(enabled),
    oauthCallbackRoute: useOAuthCallbackRoute(enabled),
  };
}

/** The route of each full-page view. */
export type ViewRoutes = ReturnType<typeof useViewRoutes>;

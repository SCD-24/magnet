import { useOAuthCallbackRoute } from '../connections/OAuthCallback';
import { useSharedRoute } from '../files/useSharedRoute';
import { useSettingsRoute } from '../settings/useSettingsRoute';
import { useReviewRoute } from './useReviewRoute';

export function useViewRoutes(enabled: boolean) {
  return {
    sharedRoute: useSharedRoute(enabled),
    settingsRoute: useSettingsRoute(enabled),
    reviewRoute: useReviewRoute(enabled),
    oauthCallbackRoute: useOAuthCallbackRoute(enabled),
  };
}

export type ViewRoutes = ReturnType<typeof useViewRoutes>;

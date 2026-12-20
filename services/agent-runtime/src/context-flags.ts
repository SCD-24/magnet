export function contextFlags(
  computerConfigured: boolean,
  messaging: boolean,
  webSearch: { needsKey: boolean; unavailable: boolean },
  computerGuidance = false,
  delegationHandles?: string[],
): {
  computerUnavailable?: true;
  computerGuidance?: true;
  delegation?: { handles: string[] };
  messaging: boolean;
  webSearchNeedsKey?: true;
  webSearchUnavailable?: true;
} {
  return {
    ...(computerConfigured ? {} : { computerUnavailable: true as const }),
    ...(computerGuidance ? { computerGuidance: true as const } : {}),
    ...(delegationHandles === undefined ? {} : { delegation: { handles: delegationHandles } }),
    messaging,
    ...(webSearch.needsKey ? { webSearchNeedsKey: true as const } : {}),
    ...(webSearch.unavailable ? { webSearchUnavailable: true as const } : {}),
  };
}

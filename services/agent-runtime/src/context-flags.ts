/**
 * The run-context flags that are not derived from the thread or roster: whether the computer is
 * unavailable, whether the agent can message others, whether web search is off for want of the
 * user's key or because its key check failed, and whether a computer tool is offered this turn.
 * @param computerConfigured - the deployment has a computer.
 * @param messaging - the agent can message other agents.
 * @param webSearch - why web_search was dropped: no key from the user, or the key check failed.
 * @param computerGuidance - a computer tool survived filtering, so the agent gets VM guidance.
 * @returns the fields to spread into the run context.
 */
export function contextFlags(
  computerConfigured: boolean,
  messaging: boolean,
  webSearch: { needsKey: boolean; unavailable: boolean },
  computerGuidance = false,
): {
  computerUnavailable?: true;
  computerGuidance?: true;
  messaging: boolean;
  webSearchNeedsKey?: true;
  webSearchUnavailable?: true;
} {
  return {
    ...(computerConfigured ? {} : { computerUnavailable: true as const }),
    ...(computerGuidance ? { computerGuidance: true as const } : {}),
    messaging,
    ...(webSearch.needsKey ? { webSearchNeedsKey: true as const } : {}),
    ...(webSearch.unavailable ? { webSearchUnavailable: true as const } : {}),
  };
}

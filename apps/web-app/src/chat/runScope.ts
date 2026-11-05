import type { Approval } from '../api';

/** Risk classes the Guard lets a run grant come from (approval_scope.rs RUN_SCOPE_RISKS). */
const RUN_SCOPE_RISKS = new Set(['read', 'write_reversible']);
const EGRESS_PREFIX = 'egress:';
/** Tool ref of a request the egress proxy raised; the Guard takes any approve of it as a run grant. */
const EGRESS_TOOL_REF = 'magnet.egress';

/**
 * Whether the egress proxy raised this approval: a CONNECT has no action to bind "once" to.
 * @param approval - the approval.
 * @returns true for a proxy-raised request.
 */
export function isEgressApproval(approval: Approval): boolean {
  return approval.action.toolRef === EGRESS_TOOL_REF;
}

/** The host an action reaches: of a URL destination or an egress card; agent messages have none. */
function destinationHost(destination: unknown): string | null {
  if (typeof destination !== 'string') return null;
  if (destination.startsWith(EGRESS_PREFIX)) return destination.slice(EGRESS_PREFIX.length) || null;
  try {
    const url = new URL(destination);
    return /^https?:$/.test(url.protocol) && url.hostname ? url.hostname : null;
  } catch {
    return null;
  }
}

/**
 * Whether "Approve for this run" can be offered: the Guard grants run scope only to a card with
 * a run and a host whose risk class is not high; a proxy-raised request is always a run grant.
 * @param approval - the approval.
 * @returns true when a run decision can succeed in principle.
 */
export function offersRunScope(approval: Approval): boolean {
  return (
    Boolean(approval.runId) &&
    destinationHost(approval.action.destination) !== null &&
    (isEgressApproval(approval) || RUN_SCOPE_RISKS.has(approval.riskClass))
  );
}

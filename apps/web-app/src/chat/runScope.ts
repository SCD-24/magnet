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

/** The host and port of an egress key; port is null when the key carries none. */
export interface EgressTarget {
  host: string;
  port: number | null;
}

/**
 * The host and optional port of an egress card: the key after `egress:` is the bare host, or
 * `host:port` for a port other than 80 and 443. A bracketed IPv6 host keeps its brackets; a bare
 * IPv6 address has no port.
 * @param destination - the action destination.
 * @returns the host and port, or null when the destination is not an egress key.
 */
export function egressTarget(destination: unknown): EgressTarget | null {
  if (typeof destination !== 'string' || !destination.startsWith(EGRESS_PREFIX)) return null;
  const key = destination.slice(EGRESS_PREFIX.length);
  const colon = key.lastIndexOf(':');
  const tail = key.slice(colon + 1);
  const bareIpv6 = key.slice(0, colon).includes(':') && !key.startsWith('[');
  if (colon <= 0 || !/^\d+$/.test(tail) || bareIpv6) return { host: key, port: null };
  return { host: key.slice(0, colon), port: Number(tail) };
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

import type { Approval } from '../api';

const RUN_SCOPE_RISKS = new Set(['read', 'write_reversible']);
const EGRESS_PREFIX = 'egress:';
const EGRESS_TOOL_REF = 'magnet.egress';

export function isEgressApproval(approval: Approval): boolean {
  return approval.action.toolRef === EGRESS_TOOL_REF;
}

export interface EgressTarget {
  host: string;
  port: number | null;
}

export function egressTarget(destination: unknown): EgressTarget | null {
  if (typeof destination !== 'string' || !destination.startsWith(EGRESS_PREFIX)) return null;
  const key = destination.slice(EGRESS_PREFIX.length);
  const colon = key.lastIndexOf(':');
  const tail = key.slice(colon + 1);
  const bareIpv6 = key.slice(0, colon).includes(':') && !key.startsWith('[');
  if (colon <= 0 || !/^\d+$/.test(tail) || bareIpv6) return { host: key, port: null };
  return { host: key.slice(0, colon), port: Number(tail) };
}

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

export function offersRunScope(approval: Approval): boolean {
  return (
    Boolean(approval.runId) &&
    destinationHost(approval.action.destination) !== null &&
    (isEgressApproval(approval) || RUN_SCOPE_RISKS.has(approval.riskClass))
  );
}

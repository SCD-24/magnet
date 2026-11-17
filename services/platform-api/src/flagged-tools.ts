/**
 * The tools behind the NATIVE_DEVELOPMENT flag: while it is off, no request may add a setup-only
 * tool to an agent that does not hold it. An agent that already holds one keeps it.
 */
import type { ServerResponse } from 'node:http';
import { isSetupOnlyTool } from '@magnet/api-contract/setups';
import { sendError } from '@magnet/service-kit';

const HTTP_UNPROCESSABLE = 422;

/** A grant as far as the flag check reads it: its tool id. */
interface ToolRef {
  tool_id: string;
}

/**
 * The setup-only tool ids in `next` that `current` does not hold, in `next` order.
 * @param current - the agent's allowlist (empty for a new agent).
 * @param next - the allowlist the request would save.
 * @returns the setup-only tool ids the request would add.
 */
export function newFlaggedTools(current: readonly ToolRef[], next: readonly ToolRef[]): string[] {
  const held = new Set(current.map((t) => t.tool_id));
  return next.map((t) => t.tool_id).filter((id) => isSetupOnlyTool(id) && !held.has(id));
}

/**
 * Whether a request may save `next` over `current`: always while NATIVE_DEVELOPMENT is on, and
 * otherwise when it adds no setup-only tool. Answers 422 `tool_not_available` when it may not.
 * @param deps - carries the NATIVE_DEVELOPMENT flag.
 * @param current - the agent's allowlist (empty for a new agent).
 * @param next - the allowlist the request would save.
 * @param res - response; receives the 422 when the request adds a setup-only tool.
 * @returns true when the request may go on; false after answering.
 */
export function flaggedToolsAllowed(
  deps: { nativeDevelopment?: boolean | undefined },
  current: readonly ToolRef[],
  next: readonly ToolRef[],
  res: ServerResponse,
): boolean {
  if (deps.nativeDevelopment === true) return true;
  const [added] = newFlaggedTools(current, next);
  if (added === undefined) return true;
  const message = `the ${added} tool is not available in this deployment`;
  sendError(res, HTTP_UNPROCESSABLE, 'tool_not_available', message);
  return false;
}

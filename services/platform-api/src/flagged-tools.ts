import type { ServerResponse } from 'node:http';
import { isSetupOnlyTool } from '@magnet/api-contract/setups';
import { sendError } from '@magnet/service-kit';

const HTTP_UNPROCESSABLE = 422;

interface ToolRef {
  tool_id: string;
}

export function newFlaggedTools(current: readonly ToolRef[], next: readonly ToolRef[]): string[] {
  const held = new Set(current.map((t) => t.tool_id));
  return next.map((t) => t.tool_id).filter((id) => isSetupOnlyTool(id) && !held.has(id));
}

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

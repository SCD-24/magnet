import type { AgentToolGrant } from '@magnet/api-contract';

const SKILLS_TOOL = 'skills';
const PROPOSE = 'propose';
const READ = 'read';

/** Whether the allowlist lets the agent propose skills. */
export function isProposeOn(tools: readonly AgentToolGrant[]): boolean {
  return tools.some((grant) => grant.tool_id === SKILLS_TOOL && grant.actions.includes(PROPOSE));
}

/**
 * The allowlist with the skills grant's `propose` action added or removed. Every other grant and
 * the grant's other actions stay; the skills entry is never dropped (a missing one is added with
 * `read` and `propose`).
 */
export function withPropose(tools: readonly AgentToolGrant[], on: boolean): AgentToolGrant[] {
  if (!tools.some((grant) => grant.tool_id === SKILLS_TOOL)) {
    const added = { tool_id: SKILLS_TOOL, version: 1, actions: [READ, PROPOSE] };
    return on ? [...tools, added] : [...tools];
  }
  return tools.map((grant) => {
    if (grant.tool_id !== SKILLS_TOOL) return grant;
    const rest = grant.actions.filter((action) => action !== PROPOSE);
    return { ...grant, actions: on ? [...rest, PROPOSE] : rest };
  });
}

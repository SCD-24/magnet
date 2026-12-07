/**
 * What an agent is told about where it may write: its own shared folder, its scratch folder and a
 * room's folder, and which of those facts apply to a turn. The shared files have one folder per
 * agent (`agents/<agentId>/`) and one per room (`rooms/<roomId>/`); the VM mounts them under
 * /shared, and the files tool names the same root with a leading `/`, while its paths without one
 * start in the agent's own folder. A sub-agent with a working folder of its own is told none of
 * this: it may write only inside that folder.
 */
import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { COMPUTER_TOOL, granted } from './environment-tools.js';

const FILES_TOOL = 'files';
const EXEC_ACTION = 'exec';

/** Whether /shared is on the agent's computer; `unknown` when its placement was not read. */
type SharedMount = 'mounted' | 'unknown' | 'absent';

const ROOM_FOLDERS = 'rooms/<roomId>/ of rooms you belong to';

/** The agent's own folder under /shared and the write limit there; none when not mounted. */
function vmFolderFact(agentId: string, mount: SharedMount): string[] {
  const folder = `/shared/agents/${agentId}/`;
  if (mount === 'mounted') {
    return [
      `Your own folder is ${folder}. In /shared you can write only inside your own folder and inside /shared/${ROOM_FOLDERS}.`,
    ];
  }
  if (mount === 'unknown') {
    return [
      `If /shared is available, your own folder is ${folder}, and in /shared you can write only inside it and inside /shared/${ROOM_FOLDERS}.`,
    ];
  }
  return [];
}

/** Where the files tool's relative paths go, and what else it can write. */
function filesFolderFact(agentId: string, mount: SharedMount, vm: boolean): string {
  const relative = `In the files tool, a path without a leading / is inside your own folder (agents/${agentId}/ of the user's shared files).`;
  if (mount === 'absent') return `${relative} That folder is not on your computer.`;
  if (vm)
    return `${relative} A leading / starts at the root of /shared, with the same write limits.`;
  return `${relative} It can write only there and, if your settings give you shared files, in /${ROOM_FOLDERS}.`;
}

/**
 * What an agent is told about its own folder in the shared files.
 * @param agentId - the agent's id.
 * @param has - whether /shared is on its computer, and which of computer and files tool it has.
 * @returns the sentences; none with neither tool.
 */
function ownFolderFacts(
  agentId: string,
  has: { mount: SharedMount; vm: boolean; files: boolean },
): string[] {
  return [
    ...(has.vm ? vmFolderFact(agentId, has.mount) : []),
    ...(has.files ? [filesFolderFact(agentId, has.mount, has.vm)] : []),
  ];
}

/** The scratch folder rule; names no task, so it is the same from task to task. */
const SCRATCH_FACT =
  'Put temporary files in ~/scratch/<task id>/ (the task context gives the path for this task): create it with mkdir -p. It is wiped automatically when the task ends, so keep nothing there that must last. Never put temporary files in /shared.';

/**
 * This task's scratch folder.
 * @param taskId - the task's id.
 */
function scratchPathFact(taskId: string): string {
  return `Your scratch folder for this task is ~/scratch/${taskId}/.`;
}

/**
 * Where a room's shared output goes, as each of the agent's tools names it.
 * @param roomId - the room's id.
 * @param has - whether /shared is on its computer, and which of computer and files tool it has.
 * @returns the sentences; empty when /shared is absent or the agent has neither tool.
 */
function roomFolderFact(
  roomId: string,
  has: { mount: SharedMount; vm: boolean; files: boolean },
): string {
  if (has.mount === 'absent' || (!has.vm && !has.files)) return '';
  const folder = `/rooms/${roomId}/`;
  const files = has.files ? ` (files tool: ${folder})` : '';
  const paths = has.vm ? `/shared${folder}${files}` : `${folder} in the files tool`;
  const hedge =
    has.mount === 'unknown'
      ? ' This needs shared files, which could not be checked: if the folder is missing or refused, say so.'
      : '';
  return `Put the room's shared output in the room's folder: ${paths}.${hedge}`;
}

/** Whether /shared is on the computer, from the placement read at task start. */
function mountOf(computer: RunContext['computer']): SharedMount {
  if (computer === undefined || computer === 'unknown') return 'unknown';
  return computer.isolated && !computer.sharedEnabled ? 'absent' : 'mounted';
}

/** What the folder facts depend on. */
function accessOf(tools: readonly AgentTool[], context: RunContext) {
  return {
    mount: mountOf(context.computer),
    vm: granted(tools, COMPUTER_TOOL),
    files: granted(tools, FILES_TOOL),
  };
}

/** Whether the turn is a sub-agent's that has a working folder of its own. */
function confined(context: RunContext): boolean {
  return context.subAgent?.workspace !== undefined;
}

/** Whether commands can be run, so a scratch folder can be made. */
function canExec(tools: readonly AgentTool[]): boolean {
  return tools.some((t) => t.toolId === COMPUTER_TOOL && t.action === EXEC_ACTION);
}

/**
 * The stable folder lines of the environment block: own shared folder, then the scratch rule.
 * @param tools - the tools offered this turn.
 * @param context - the run context.
 * @param agentId - the agent's id; absent = nothing is said.
 */
export function folderLines(
  tools: readonly AgentTool[],
  context: RunContext,
  agentId: string | undefined,
): string[] {
  if (agentId === undefined || confined(context)) return [];
  return [
    ...ownFolderFacts(agentId, accessOf(tools, context)),
    ...(canExec(tools) ? [SCRATCH_FACT] : []),
  ];
}

/**
 * This task's scratch path, for the task's own context.
 * @param tools - the tools offered this turn.
 * @param context - the run context.
 * @param taskId - the task's id; absent = nothing is said.
 */
export function scratchBlock(
  tools: readonly AgentTool[],
  context: RunContext,
  taskId: string | undefined,
): string {
  if (taskId === undefined || confined(context) || !canExec(tools)) return '';
  return scratchPathFact(taskId);
}

/**
 * The room's folder line of a room turn.
 * @param tools - the tools offered this turn.
 * @param context - the run context.
 * @param roomId - the room's id, which is the turn's thread id; absent = nothing is said.
 */
export function roomFolderLine(
  tools: readonly AgentTool[],
  context: RunContext,
  roomId: string | undefined,
): string {
  if (roomId === undefined || confined(context)) return '';
  return roomFolderFact(roomId, accessOf(tools, context));
}

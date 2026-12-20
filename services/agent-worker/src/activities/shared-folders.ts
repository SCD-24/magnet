import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { COMPUTER_TOOL, granted } from './environment-tools.js';

const FILES_TOOL = 'files';
const EXEC_ACTION = 'exec';

type SharedMount = 'mounted' | 'unknown' | 'absent';

const ROOM_FOLDERS = 'rooms/<roomId>/ of rooms you belong to';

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

function filesFolderFact(agentId: string, mount: SharedMount, vm: boolean): string {
  const relative = `In the files tool, a path without a leading / is inside your own folder (agents/${agentId}/ of the user's shared files).`;
  if (mount === 'absent') return `${relative} That folder is not on your computer.`;
  if (vm)
    return `${relative} A leading / starts at the root of /shared, with the same write limits.`;
  return `${relative} It can write only there and, if your settings give you shared files, in /${ROOM_FOLDERS}.`;
}

function ownFolderFacts(
  agentId: string,
  has: { mount: SharedMount; vm: boolean; files: boolean },
): string[] {
  return [
    ...(has.vm ? vmFolderFact(agentId, has.mount) : []),
    ...(has.files ? [filesFolderFact(agentId, has.mount, has.vm)] : []),
  ];
}

const SCRATCH_FACT =
  'Put temporary files in ~/scratch/<task id>/ (the task context gives the path for this task): create it with mkdir -p. It is wiped automatically when the task ends, so keep nothing there that must last. Never put temporary files in /shared.';

function scratchPathFact(taskId: string): string {
  return `Your scratch folder for this task is ~/scratch/${taskId}/.`;
}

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

function mountOf(computer: RunContext['computer']): SharedMount {
  if (computer === undefined || computer === 'unknown') return 'unknown';
  return computer.isolated && !computer.sharedEnabled ? 'absent' : 'mounted';
}

function accessOf(tools: readonly AgentTool[], context: RunContext) {
  return {
    mount: mountOf(context.computer),
    vm: granted(tools, COMPUTER_TOOL),
    files: granted(tools, FILES_TOOL),
  };
}

function confined(context: RunContext): boolean {
  return context.subAgent?.workspace !== undefined;
}

function canExec(tools: readonly AgentTool[]): boolean {
  return tools.some((t) => t.toolId === COMPUTER_TOOL && t.action === EXEC_ACTION);
}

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

export function scratchBlock(
  tools: readonly AgentTool[],
  context: RunContext,
  taskId: string | undefined,
): string {
  if (taskId === undefined || confined(context) || !canExec(tools)) return '';
  return scratchPathFact(taskId);
}

export function roomFolderLine(
  tools: readonly AgentTool[],
  context: RunContext,
  roomId: string | undefined,
): string {
  if (roomId === undefined || confined(context)) return '';
  return roomFolderFact(roomId, accessOf(tools, context));
}

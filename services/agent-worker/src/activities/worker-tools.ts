/**
 * Tools the worker executes itself after a Guard ALLOW (routines, skills, secrets, rooms, plan,
 * memory, ask_user and work_item): none of them is a Guard-run action.
 */
import { isMemoryTool } from '../memory/executor.js';
import { isPlanTool } from '../plan/executor.js';
import { isWorkItemTool } from '../work-item/executor.js';
import { isRoomsTool, runRoomsCall } from '../rooms/executor.js';
import type { RoomsScope, RoomsStep } from '../rooms/executor.js';
import { isAskUserTool } from '../questions/tool.js';
import { isRoutinesTool } from '../routines/executor.js';
import { isSecretsTool } from '../secrets/executor.js';
import { isSkillsTool } from '../skills/executor.js';
import type { SkillsScope } from '../skills/executor.js';

export { isRoomsTool };
export type { RoomsScope } from '../rooms/executor.js';
/** What the worker-executed tools need from the step beyond its ids: the rooms and skills scopes. */
export type WorkerScope = RoomsScope & SkillsScope;

/** An ALLOWed rooms tool use: the call, the tool's action and its proposal's request id. */
interface AllowedRooms {
  call: { toolUseId: string; modelName: string; input: unknown };
  tool: { action: string };
  requestId: string;
}

/** Run an ALLOWed rooms tool use. */
export function runRooms(step: RoomsStep, a: AllowedRooms): ReturnType<typeof runRoomsCall> {
  return runRoomsCall(step, { ...a.call, action: a.tool.action, requestId: a.requestId });
}

/** True for a worker-executed first-party tool: its ALLOW is not a Guard-executed action. */
export function isWorkerExecutedTool(toolRef: string): boolean {
  return (
    isRoutinesTool(toolRef) ||
    isSkillsTool(toolRef) ||
    isSecretsTool(toolRef) ||
    isRoomsTool(toolRef) ||
    isPlanTool(toolRef) ||
    isMemoryTool(toolRef) ||
    isAskUserTool(toolRef) ||
    isWorkItemTool(toolRef)
  );
}

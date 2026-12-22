import { isMemoryTool } from '../memory/executor.js';
import { isPlanTool } from '../plan/executor.js';
import { isDecisionTool } from '../decision/executor.js';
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
export type WorkerScope = RoomsScope & SkillsScope;

interface AllowedRooms {
  call: { toolUseId: string; modelName: string; input: unknown };
  tool: { action: string };
  requestId: string;
}

export function runRooms(step: RoomsStep, a: AllowedRooms): ReturnType<typeof runRoomsCall> {
  return runRoomsCall(step, { ...a.call, action: a.tool.action, requestId: a.requestId });
}

export function isWorkerExecutedTool(toolRef: string): boolean {
  return (
    isRoutinesTool(toolRef) ||
    isSkillsTool(toolRef) ||
    isSecretsTool(toolRef) ||
    isRoomsTool(toolRef) ||
    isPlanTool(toolRef) ||
    isMemoryTool(toolRef) ||
    isAskUserTool(toolRef) ||
    isWorkItemTool(toolRef) ||
    isDecisionTool(toolRef)
  );
}

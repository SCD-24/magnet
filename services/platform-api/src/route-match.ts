import { isAgentBudgetRoute } from './agent-budget.js';
import { isAgentDelegatesRoute } from './agent-delegates.js';
import { isAgentMemoryRoute } from './agent-memory.js';
import { isAgentToolPermissionsRoute } from './agent-tool-permissions.js';
import { isAgentToolsRoute } from './agent-tools.js';
import { isChannelRoute } from './channels.js';
import { isComputerControlRoute } from './computer-control.js';
import { isComputerRoute } from './computer.js';
import { isComputerSettingsRoute } from './computer-settings.js';
import { isModelProviderRoute } from './model-providers.js';
import { isRoomPauseRoute } from './room-pauses.js';
import { isRoomRoute } from './rooms.js';
import { isRoutineRoute } from './routines.js';
import { isSharedFilesRoute } from './shared-files.js';
import { isSystemGuidanceRoute } from './system-guidance.js';

/**
 * Whether a request belongs to one of the feature modules that own their routes (shared files,
 * agent memories, channels, model providers, routines, computer, rooms), whatever the method.
 * @param method - request method.
 * @param path - request path.
 */
export function isFeatureRoute(method: string | undefined, path: string): boolean {
  return (
    isSharedFilesRoute(method, path) ||
    isAgentBudgetRoute(method, path) ||
    isAgentMemoryRoute(method, path) ||
    isAgentToolPermissionsRoute(method, path) ||
    isAgentToolsRoute(method, path) ||
    isAgentDelegatesRoute(method, path) ||
    isChannelRoute(method, path) ||
    isModelProviderRoute(method, path) ||
    isRoutineRoute(method, path) ||
    isComputerRoute(method, path) ||
    isComputerSettingsRoute(method, path) ||
    isComputerControlRoute(method, path) ||
    isRoomRoute(method, path) ||
    isRoomPauseRoute(method, path) ||
    isSystemGuidanceRoute(method, path)
  );
}

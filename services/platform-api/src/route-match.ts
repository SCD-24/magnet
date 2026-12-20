import type { IncomingMessage, ServerResponse } from 'node:http';
import { dispatchAgentConnections, isAgentConnectionsRoute } from './agent-connections.js';
import type { AgentConnectionsDeps } from './agent-connections.js';
import { dispatchBrain, isBrainRoute } from './brain.js';
import type { BrainDeps } from './brain.js';
import { isAgentBudgetRoute } from './agent-budget.js';
import { dispatchAgentBudgetDefault, isAgentBudgetDefaultRoute } from './agent-budget-default.js';
import type { AgentBudgetDefaultDeps } from './agent-budget-default.js';
import { isAgentDelegatesRoute } from './agent-delegates.js';
import { isAgentMemoryRoute } from './agent-memory.js';
import { isAgentPinsRoute } from './agent-pins.js';
import { isAgentToolPermissionsRoute } from './agent-tool-permissions.js';
import { isAgentToolsRoute } from './agent-tools.js';
import { isChannelRoute } from './channels.js';
import { isComputerControlRoute } from './computer-control.js';
import { isComputerRoute } from './computer.js';
import { isComputerSettingsRoute } from './computer-settings.js';
import { dispatchSharedComputer, isSharedComputerRoute } from './computer-shared.js';
import type { SharedComputerDeps } from './computer-shared.js';
import { dispatchComputerWakes, isComputerWakesRoute } from './computer-wakes.js';
import { dispatchConnectionChanges, isConnectionChangesRoute } from './connection-changes.js';
import { dispatchConnectors, isConnectorsRoute } from './connectors.js';
import type { ConnectorsDeps } from './connectors.js';
import { dispatchConnectorsListed, isConnectorsListedRoute } from './connectors-listed.js';
import type { ConnectorsListedDeps } from './connectors-listed.js';
import { dispatchGate, isGateRoute, type GateSettingsDeps } from './gate-settings.js';
import { isDecisionProvidersRoute } from './decision-providers.js';
import { isDevelopmentRoute } from './development.js';
import { isModelProviderRoute } from './model-providers.js';
import { isPlansRoute } from './plans.js';
import { isRoomPauseRoute } from './room-pauses.js';
import { isRoomRoute } from './rooms.js';
import { isRoutineGrantRoute } from './routine-grants.js';
import { isRoutineRoute } from './routines.js';
import { dispatchSecrets, isSecretsRoute } from './secrets.js';
import type { SecretsDeps } from './secrets.js';
import type { SetupDeps } from './setup-skill-rows.js';
import { dispatchSetups, isSetupsRoute } from './setups.js';
import { isSharedFilesRoute } from './shared-files.js';
import {
  dispatchUserSettings as dispatchSkillSettings,
  isUserSettingsRoute as isSkillSettingsRoute,
} from './skills.js';
import type { SkillsDeps } from './skills.js';
import { dispatchSkillProposals, isSkillProposalsRoute } from './skill-proposals.js';
import { dispatchSkillVersions, isSkillVersionsRoute } from './skill-versions.js';
import { isSubAgentsRoute } from './sub-agents.js';
import { isSystemGuidanceRoute } from './system-guidance.js';
import { dispatchDevSettings, isDevSettingsRoute } from './dev-settings.js';
import { dispatchTaskFeedback, isTaskFeedbackRoute } from './task-feedback.js';
import type { TaskFeedbackDeps } from './task-feedback.js';
import { dispatchQuestions, isQuestionRoute } from './questions.js';
import type { QuestionsDeps } from './questions.js';
import { dispatchTaskStatus, isTaskStatusRoute } from './task-status.js';
import { dispatchFeedback, isFeedbackRoute } from './feedback.js';
import type { FeedbackDeps } from './feedback.js';
import { dispatchThreads, isThreadRoute } from './thread-routes.js';
import type { ThreadRoutesDeps } from './thread-routes.js';
import type { TaskStatusDeps } from './task-status.js';
import { dispatchModelRouting, isModelRoutingRoute } from './model-routing.js';
import type { ModelRoutingDeps } from './model-routing.js';
import { dispatchRetrieval, isRetrievalRoute } from './retrieval-settings.js';
import type { RetrievalDeps } from './retrieval-settings.js';
import { isAccountErasureRoute } from './account-erasure.js';
import { dispatchUserPreferences, isUserPreferencesRoute } from './user-preferences.js';
import type { UserPreferencesDeps } from './user-preferences.js';

export function isFeatureRoute(method: string | undefined, path: string): boolean {
  return (
    isSharedFilesRoute(method, path) ||
    isAgentBudgetRoute(method, path) ||
    isAgentMemoryRoute(method, path) ||
    isAgentPinsRoute(method, path) ||
    isAgentToolPermissionsRoute(method, path) ||
    isAgentToolsRoute(method, path) ||
    isAgentConnectionsRoute(method, path) ||
    isAgentDelegatesRoute(method, path) ||
    isGateRoute(method, path) ||
    isChannelRoute(method, path) ||
    isModelProviderRoute(method, path) ||
    isDecisionProvidersRoute(method, path) ||
    isRoutineOrGrantRoute(method, path) ||
    isComputerRoute(method, path) ||
    isComputerSettingsRoute(method, path) ||
    isComputerControlRoute(method, path) ||
    isRoomRoute(method, path) ||
    isRoomPauseRoute(method, path) ||
    isSystemGuidanceRoute(method, path) ||
    isSubAgentsRoute(method, path) ||
    isPlanOrDevelopmentRoute(method, path)
  );
}

function isRoutineOrGrantRoute(method: string | undefined, path: string): boolean {
  return (
    isRoutineRoute(method, path) ||
    isRoutineGrantRoute(method, path) ||
    isAccountErasureRoute(method, path)
  );
}

function isPlanOrDevelopmentRoute(method: string | undefined, path: string): boolean {
  return isPlansRoute(method, path) || isDevelopmentRoute(method, path);
}

export function isUserSettingsRoute(method: string | undefined, path: string): boolean {
  return (
    isSkillSettingsRoute(method, path) ||
    isSkillVersionsRoute(method, path) ||
    isSkillProposalsRoute(method, path) ||
    isSetupsRoute(method, path) ||
    isSecretsRoute(method, path) ||
    isConnectorsRoute(method, path) ||
    isConnectionChangesRoute(method, path) ||
    isConnectorsListedRoute(method, path) ||
    isBrainRoute(method, path) ||
    isTaskFeedbackRoute(method, path) ||
    isQuestionRoute(method, path) ||
    isTaskStatusRoute(method, path) ||
    isUserPreferencesRoute(method, path) ||
    isAgentBudgetDefaultRoute(method, path) ||
    isModelRoutingRoute(method, path) ||
    isRetrievalRoute(method, path) ||
    isSharedComputerRoute(method, path) ||
    isComputerWakesRoute(method, path) ||
    isDevSettingsRoute(method, path) ||
    isThreadRoute(method, path) ||
    isFeedbackRoute(method, path)
  );
}

type UserSettingsDeps = SkillsDeps &
  SetupDeps &
  SecretsDeps &
  GateSettingsDeps &
  ConnectorsDeps &
  ConnectorsListedDeps &
  AgentConnectionsDeps &
  BrainDeps &
  TaskFeedbackDeps &
  QuestionsDeps &
  TaskStatusDeps &
  UserPreferencesDeps &
  AgentBudgetDefaultDeps &
  ModelRoutingDeps &
  RetrievalDeps &
  SharedComputerDeps &
  ThreadRoutesDeps &
  FeedbackDeps;

function dispatchSkillsAndSetups(
  deps: UserSettingsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
  stepUp: boolean,
): Promise<void> | null {
  return (
    dispatchSkillSettings(deps, userId, req, path, res) ??
    dispatchSkillVersions(deps, userId, req, path, res) ??
    dispatchSkillProposals(deps, userId, req, path, res) ??
    dispatchSetups(deps, userId, req, path, res) ??
    dispatchSecrets(deps, userId, req, path, res, stepUp) ??
    dispatchTaskStatus(deps, userId, req, path, res) ??
    dispatchQuestions(deps, userId, req, path, res) ??
    dispatchAgentBudgetDefault(deps, userId, req, path, res) ??
    dispatchThreads(deps, userId, req, path, res) ??
    dispatchFeedback(deps, userId, req, path, res)
  );
}

export function dispatchUserSettings(
  deps: UserSettingsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
  stepUp = false,
): Promise<void> | null {
  return (
    dispatchSkillsAndSetups(deps, userId, req, path, res, stepUp) ??
    dispatchConnectors(deps, userId, req, path, res) ??
    dispatchConnectionChanges(deps, userId, req, path, res) ??
    dispatchConnectorsListed(deps, userId, req, path, res) ??
    dispatchAgentConnections(deps, userId, req, path, res) ??
    dispatchBrain(deps, userId, req, path, res) ??
    dispatchTaskFeedback(deps, userId, req, path, res) ??
    dispatchUserPreferences(deps, userId, req, path, res) ??
    dispatchModelRouting(deps, userId, req, path, res) ??
    dispatchRetrieval(deps, userId, req, path, res) ??
    dispatchSharedComputer(deps, userId, req, path, res) ??
    dispatchComputerWakes(deps, userId, req, path, res) ??
    dispatchDevSettings(deps, userId, req, path, res) ??
    dispatchGate(deps, userId, req, path, res)
  );
}

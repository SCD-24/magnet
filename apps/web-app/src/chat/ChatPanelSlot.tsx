import { useState, type ReactNode } from 'react';
import { AgentBudgetSection } from '../agents/AgentBudgetSection';
import { AgentConnectionsSection } from '../agents/AgentConnectionsSection';
import { AgentSkillsSection } from '../agents/AgentSkillsSection';
import { AgentUsageSection } from '../agents/AgentUsageSection';
import { DelegatesSection } from '../agents/DelegatesSection';
import { EffectiveModelSection } from '../agents/EffectiveModelSection';
import { DangerZoneSection, DefaultAgentSection } from '../agents/DangerZoneSection';
import { ProfileSection } from '../agents/ProfileSection';
import { QuestionsSection } from '../agents/QuestionsSection';
import { SetupSection } from '../agents/SetupSection';
import { WebSearchNotice } from '../agents/WebSearchNotice';
import { ComputerSection } from '../computer/ComputerSection';
import { AgentDevelopmentSection } from '../development/AgentDevelopmentSection';
import { AgentSkipAllSection } from '../gate/AgentSkipAllSection';
import { ReachOutsideSection } from '../gate/ReachOutsideSection';
import { PinsSection } from '../knowledge/PinsSection';
import { PlansTab } from '../plans/PlansTab';
import { usePlans } from '../plans/usePlans';
import { RoutinesSection } from '../routines/RoutinesSection';
import { ModelSection } from '../settings/ModelSection';
import { NotificationsSection } from '../settings/NotificationsSection';
import type { Agent } from '../api';
import type { ConnectionsApi } from '../connections/connectionsApi';
import { AgentPanel } from './AgentPanel';
import type { AgentLifecycle } from './agentLifecycle';
import type { ChatViewProps } from './ChatView';
import type { AgentPanelSection, useAgentPanel } from './useAgentPanel';
import type { useSelection } from './useSelection';

/** The connections client of the agent panel. */
export interface PanelConnections {
  /** Without it the Connections section is not shown. */
  connections?: ConnectionsApi;
}

/** Props of ChatPanel. */
export interface ChatPanelProps extends ChatViewProps {
  agent: Agent;
  selection: Pick<ReturnType<typeof useSelection>, 'agent' | 'openAgentChat'>;
  panel: ReturnType<typeof useAgentPanel>;
  /** Archive, unarchive and delete; without it the Overview has no Danger zone. */
  lifecycle?: AgentLifecycle;
}

/**
 * Wraps `action` so `close` runs first.
 * @param close - runs first.
 * @param action - the wrapped action.
 * @returns the wrapper; undefined when there is no action.
 */
export function thenClose(close: () => unknown, action?: () => void): (() => void) | undefined {
  const run = (): void => {
    close();
    action?.();
  };
  return action && run;
}

function noopSaved(): void {
  // Without a session owner the saved agent is only shown by the section itself.
}

/** Routines of the agent; a run's conversation opens in the agent's chat. */
function AgentRoutines({ api, stream, selection, onUnauthorized }: ChatPanelProps) {
  const { agent, openAgentChat } = selection;
  const onOpenThread = (threadId: string): void =>
    openAgentChat({ agentId: agent.id, threadId, messageId: '' });
  return (
    <RoutinesSection
      api={api}
      tools={api}
      stream={stream}
      agent={agent}
      onUnauthorized={onUnauthorized}
      onOpenThread={onOpenThread}
    />
  );
}

/** Profile of the agent; a saved profile goes back to the session. */
function AgentProfile({ agent, api, onAgentSaved, onUnauthorized }: ChatPanelProps) {
  return (
    <ProfileSection
      api={api}
      agent={agent}
      onSaved={onAgentSaved ?? noopSaved}
      onUnauthorized={onUnauthorized}
    />
  );
}

/**
 * A focus target for a panel section whose own heading has none, so the panel (and the slash
 * commands) can open on it.
 */
function SectionAnchor({ section, children }: { section: AgentPanelSection; children: ReactNode }) {
  return (
    <div data-panel-section={section} tabIndex={-1}>
      {children}
    </div>
  );
}

/** Who the agent may delegate tasks to, chosen among the user's other agents. */
function AgentDelegates({ agent, agents, api, onUnauthorized }: ChatPanelProps) {
  return (
    <SectionAnchor section="delegates">
      <DelegatesSection
        key={agent.id}
        api={api}
        agent={agent}
        agents={agents}
        onUnauthorized={onUnauthorized}
      />
    </SectionAnchor>
  );
}

/** Panel props with the setup revision, bumped after each setup change so sections reload. */
type RevisedProps = ChatPanelProps & { revision: number };

/** The agent's setup; keyed by agent so switching agents starts fresh. */
function AgentSetup({
  agent,
  api,
  onUnauthorized,
  onChanged,
}: ChatPanelProps & { onChanged: () => void }) {
  return (
    <SetupSection
      key={agent.id}
      api={api}
      agent={agent}
      onUnauthorized={onUnauthorized}
      onChanged={onChanged}
    />
  );
}

/** Per-agent skill switches; keyed by agent and setup revision, so either change starts fresh. */
function AgentSkills({ agent, api, onUnauthorized, revision }: RevisedProps) {
  return (
    <AgentSkillsSection
      key={`${agent.id}:${String(revision)}`}
      api={api}
      agent={agent}
      onUnauthorized={onUnauthorized}
    />
  );
}

/** Connections of the agent, when the session has a connections client. */
function AgentConnections({ agent, api, connections, onUnauthorized, revision }: RevisedProps) {
  if (!connections) return null;
  return (
    <AgentConnectionsSection
      key={`${agent.id}:${String(revision)}`}
      api={connections}
      tools={api}
      agent={agent}
      onUnauthorized={onUnauthorized}
    />
  );
}

/**
 * Setup, Skills and Connections. The setup revision is bumped after each setup change and keys
 * the sibling sections, which load on mount, so they read the agent again.
 */
function SetupAndSkills(props: ChatPanelProps) {
  const [revision, setRevision] = useState(0);
  return (
    <>
      <AgentSetup {...props} onChanged={() => setRevision((n) => n + 1)} />
      <AgentSkills {...props} revision={revision} />
      <AgentConnections {...props} revision={revision} />
    </>
  );
}

/** Pinned knowledge of the agent; keyed so it cannot share a key with its sibling sections. */
function AgentPinned({ agent, api, onUnauthorized }: ChatPanelProps) {
  return (
    <PinsSection key={`pins:${agent.id}`} api={api} agent={agent} onUnauthorized={onUnauthorized} />
  );
}

/** Make default agent (or the default note), when the session can change agents. */
function AgentDefault({ agent, lifecycle }: ChatPanelProps) {
  if (!lifecycle) return null;
  return (
    <DefaultAgentSection
      agent={agent}
      isDefault={agent.id === lifecycle.defaultAgentId}
      onMakeDefault={() => lifecycle.makeDefault(agent.id)}
    />
  );
}

/** Archive, Unarchive and Delete of the agent, when the session can change agents. */
function AgentDangerZone({ agent, lifecycle }: ChatPanelProps) {
  if (!lifecycle) return null;
  return (
    <DangerZoneSection
      agent={agent}
      isDefault={agent.id === lifecycle.defaultAgentId}
      error={lifecycle.errorFor(agent.id)}
      onArchive={() => lifecycle.archive(agent.id)}
      onUnarchive={() => lifecycle.unarchive(agent.id)}
      onDelete={() => lifecycle.askDelete(agent.id)}
    />
  );
}

/** The effective model and the web search notice, which both link to Settings. */
function ModelStatus(props: ChatPanelProps) {
  const { agent, api, onUnauthorized, onOpenSettings } = props;
  return (
    <>
      <EffectiveModelSection
        api={api}
        agent={agent}
        onUnauthorized={onUnauthorized}
        onOpenSettings={onOpenSettings}
      />
      <WebSearchNotice
        api={api}
        agent={agent}
        onUnauthorized={onUnauthorized}
        onOpenSettings={onOpenSettings}
      />
    </>
  );
}

/** The agent's outside reach and its own skip-all switch; a step-up back to it reopens the question. */
function AgentGate({ agent, stepUp, resume, onUnauthorized }: ChatPanelProps) {
  return (
    <SectionAnchor section="permissions">
      <ReachOutsideSection
        key={`reach:${agent.id}`}
        agentId={agent.id}
        stepUp={stepUp}
        onUnauthorized={onUnauthorized}
        resumed={resume?.overrideAgentId === agent.id}
      />
      <AgentSkipAllSection
        key={agent.id}
        agentId={agent.id}
        stepUp={stepUp}
        onUnauthorized={onUnauthorized}
        resumed={resume?.skipAllAgentId === agent.id}
      />
    </SectionAnchor>
  );
}

/** How the agent reaches the user: Notifications, then whether it may ask questions. */
function AgentReachYou({ agent, api, onUnauthorized }: ChatPanelProps) {
  return (
    <>
      <NotificationsSection api={api} agent={agent} onUnauthorized={onUnauthorized} />
      <QuestionsSection
        key={agent.id}
        api={api}
        agentId={agent.id}
        onUnauthorized={onUnauthorized}
      />
    </>
  );
}

/** The Development section of one agent, remounted when the agent changes. */
function AgentDevelopment(props: ChatPanelProps) {
  const { agent, stepUp, onUnauthorized } = props;
  return (
    <AgentDevelopmentSection
      key={`development:${agent.id}`}
      agentId={agent.id}
      stepUp={stepUp}
      onUnauthorized={onUnauthorized}
    />
  );
}

/** 30-day usage and spend limits; the limits are keyed by agent so an open editor starts fresh. */
function AgentSpend({ agent, api, stream, onUnauthorized }: ChatPanelProps) {
  return (
    <>
      <AgentUsageSection api={api} agent={agent} stream={stream} onUnauthorized={onUnauthorized} />
      <AgentBudgetSection
        key={`budget:${agent.id}`}
        api={api}
        agent={agent}
        stream={stream}
        onUnauthorized={onUnauthorized}
      />
    </>
  );
}

/** Overview tab: Profile, effective model, web search notice, Model, delegation targets, 30-day usage, spend limits, Notifications, Questions, Setup, Skills, Connections, Pinned knowledge and Danger zone. */
function OverviewTab(props: ChatPanelProps) {
  const { agent, api, onUnauthorized, onAgentChanged } = props;
  return (
    <>
      <AgentProfile {...props} />
      <ModelStatus {...props} />
      <ModelSection
        key={agent.id}
        api={api}
        agent={agent}
        onUnauthorized={onUnauthorized}
        onAgentChanged={onAgentChanged}
      />
      <AgentGate {...props} />
      <AgentDelegates {...props} />
      <AgentSpend {...props} />
      <AgentReachYou {...props} />
      <SetupAndSkills {...props} />
      <AgentDevelopment {...props} />
      <AgentPinned {...props} />
      <AgentDefault {...props} />
      <AgentDangerZone {...props} />
    </>
  );
}

function ComputerTab(props: ChatPanelProps) {
  const { panel, agent } = props;
  return (
    <ComputerSection
      access={props.computer}
      tools={props.api}
      agentId={agent.id}
      handle={agent.handle}
      stream={props.stream}
      active={panel.tab === 'computer'}
      onUnauthorized={props.onUnauthorized}
      stepUp={props.stepUp}
      resumedRoot={props.resume?.rootAgentId === agent.id}
      onOpenSharedFiles={thenClose(panel.close, props.onOpenSharedFiles)}
      onOpenComputer={thenClose(panel.close, props.onOpenComputer)}
    />
  );
}

/** The Plans tab and whether a plan waits on the user; no tab while the agent has no plans. */
function usePlansSlot(props: ChatPanelProps) {
  const { api, agent, stream, selection, onUnauthorized, stepUp } = props;
  const { plans, needs } = usePlans({ api, agentId: agent.id, stream, onUnauthorized });
  if (plans.length === 0) return { plans: undefined, plansNeedYou: false };
  const onOpenThread = (threadId: string): void =>
    selection.openAgentChat({ agentId: agent.id, threadId, messageId: '' });
  const tab = (
    <PlansTab
      api={api}
      agent={agent}
      plans={plans}
      stream={stream}
      onUnauthorized={onUnauthorized}
      stepUp={stepUp}
      onOpenThread={onOpenThread}
    />
  );
  return { plans: tab, plansNeedYou: needs > 0 };
}

/** The open agent panel: Overview (Model, Usage, Notifications), Routines, Computer, and Plans when the agent has plans. */
export function ChatPanel(props: ChatPanelProps) {
  const { panel, agent } = props;
  const plans = usePlansSlot(props);
  return (
    <AgentPanel
      agent={agent}
      narrow={panel.narrow}
      section={panel.section ?? undefined}
      onClose={panel.close}
      tab={panel.tab}
      onTabChange={panel.setTab}
      overview={<OverviewTab {...props} />}
      routines={<AgentRoutines {...props} />}
      computer={<ComputerTab {...props} />}
      plans={plans.plans}
      plansNeedYou={plans.plansNeedYou}
    />
  );
}

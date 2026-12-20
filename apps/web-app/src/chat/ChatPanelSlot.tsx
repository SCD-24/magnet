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

export interface PanelConnections {
  connections?: ConnectionsApi;
}

export interface ChatPanelProps extends ChatViewProps {
  agent: Agent;
  selection: Pick<ReturnType<typeof useSelection>, 'agent' | 'openAgentChat'>;
  panel: ReturnType<typeof useAgentPanel>;
  lifecycle?: AgentLifecycle;
}

export function thenClose(close: () => unknown, action?: () => void): (() => void) | undefined {
  const run = (): void => {
    close();
    action?.();
  };
  return action && run;
}

function noopSaved(): void {}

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

function SectionAnchor({ section, children }: { section: AgentPanelSection; children: ReactNode }) {
  return (
    <div data-panel-section={section} tabIndex={-1}>
      {children}
    </div>
  );
}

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

type RevisedProps = ChatPanelProps & { revision: number };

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

function AgentPinned({ agent, api, onUnauthorized }: ChatPanelProps) {
  return (
    <PinsSection key={`pins:${agent.id}`} api={api} agent={agent} onUnauthorized={onUnauthorized} />
  );
}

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

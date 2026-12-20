import type { Agent, Approval } from '../api';
import { ApprovalCard } from './ApprovalCard';
import { DestinationCard } from './DestinationCard';
import { formatHandle } from './handle';
import { IDLE, groupApprovals, type Approvals } from './approvals';

function handleOf(agentId: string, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === agentId);
  return agent ? formatHandle(agent.handle) : 'the agent';
}

const AGENT_DESTINATION_PREFIX = 'agent:';

export function destinationLabel(destination: string, agents: Agent[]): string | undefined {
  if (!destination.startsWith(AGENT_DESTINATION_PREFIX)) return undefined;
  const id = destination.slice(AGENT_DESTINATION_PREFIX.length);
  const agent = agents.find((candidate) => candidate.id === id);
  return agent === undefined || agent.handle === '' ? undefined : formatHandle(agent.handle);
}

export function ApprovalCards({ approvals, agents }: { approvals?: Approvals; agents: Agent[] }) {
  if (!approvals) return null;
  return (
    <>
      {groupApprovals(approvals.state.approvals).map((group) =>
        group[0].destinationGate === true ? (
          <DestinationGroup key={group[0].runId ?? group[0].id} {...{ group, approvals, agents }} />
        ) : (
          <ApprovalCardOf key={group[0].id} approval={group[0]} {...{ approvals, agents }} />
        ),
      )}
    </>
  );
}

interface CardOfProps {
  approvals: Approvals;
  agents: Agent[];
}

function ApprovalCardOf({ approval, approvals, agents }: CardOfProps & { approval: Approval }) {
  return (
    <ApprovalCard
      approval={approval}
      ui={approvals.state.ui[approval.id] ?? IDLE}
      handle={handleOf(approval.agentId, agents)}
      destination={destinationLabel(approval.action.destination, agents)}
      onDecide={(approve, always, answer) =>
        answer
          ? approvals.decide(approval, approve, always, undefined, answer)
          : approvals.decide(approval, approve, always)
      }
      onVerify={() => approvals.verify(approval)}
      onDismiss={() => approvals.dismiss(approval.id)}
    />
  );
}

function DestinationGroup({ group, approvals, agents }: CardOfProps & { group: Approval[] }) {
  const rows = group.map((approval) => ({
    approval,
    ui: approvals.state.ui[approval.id] ?? IDLE,
    handle: handleOf(approval.agentId, agents),
    destination: destinationLabel(approval.action.destination, agents),
  }));
  return (
    <DestinationCard
      rows={rows}
      onDecide={(decided, approve, scope) =>
        decided.forEach((approval) => approvals.decide(approval, approve, false, scope))
      }
      onVerify={(approval) => approvals.verify(approval)}
    />
  );
}
